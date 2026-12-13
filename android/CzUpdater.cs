using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Threading.Tasks;
using Android.App;
using Android.Content;
using Android.OS;
using Android.Webkit;
using Java.Interop;

namespace OrangeJuiceMusic.Android
{
    /// <summary>
    /// 应用内更新：交给系统 DownloadManager 下载，下完自动拉起安装器。
    ///
    /// 为什么用 DownloadManager 而不是自己写 HttpClient：
    ///   1. 它在系统进程里下，App 切后台/被杀都能续着下，不会因为 WebView 重载就断；
    ///   2. 自带通知栏进度、断点续传、失败重试，这些自己写要几百行；
    ///   3. 下载完落到公共 Downloads 目录，用 DownloadManager 给的 content:// Uri
    ///      就能直接交给安装器，**不需要 FileProvider、不需要引 AndroidX**。
    ///      （本项目 HANDOVER.md 明确「不引 AndroidX」，这条路正好绕开。）
    ///
    /// 前端调用（见 app.js 的 doAppUpdate）：
    ///   window.czUpdate.start(url, fileName, title)  → 开始下载
    /// </summary>
    public sealed class CzUpdater : Java.Lang.Object
    {
        private readonly Activity _act;
        private static long _downloadId = -1;
        // 已经拉起过安装器的下载 id，避免轮询时反复弹
        private static readonly System.Collections.Generic.HashSet<long> _installedIds
            = new System.Collections.Generic.HashSet<long>();

        public CzUpdater(Activity act) { _act = act; }

        /// <summary>是否已经有下载在跑，避免重复提交</summary>
        [JavascriptInterface]

        // ===== 下载状态（前端 progress() 读） =====
        private static long _done = 0, _total = -1;
        private static string _status = "idle";
        private static string _err = "";
        private static long _lastBytes = -1, _lastAtMs = 0;
        private static readonly object _lock2 = new object();
        private static string _destPath = "";
        private static long _knownTotal = -1;

        // 镜像前缀：{0} 会被替换成原始 GitHub 下载地址。
        // 直连 objects.githubusercontent.com 在国内实测只有 40KB/s 左右，
        // 23MB 要下 9 分钟；这几个反代实测能到 70KB/s 以上，先测速再挑最快的。
        private static readonly string[] Mirrors =
        {
            "{0}",                                        // 直连兜底
            "https://gh-proxy.com/{0}",
            "https://ghproxy.net/{0}",
        };

        private static readonly HttpClient Http = CreateClient();
        private static HttpClient CreateClient()
        {
            var h = new HttpClient(new HttpClientHandler
            {
                AutomaticDecompression = System.Net.DecompressionMethods.None,
                AllowAutoRedirect = true,
            })
            { Timeout = TimeSpan.FromMinutes(30) };
            h.DefaultRequestHeaders.TryAddWithoutValidation("User-Agent", "cz-updater");
            return h;
        }

        private void SetState(string st, string err = "")
        {
            lock (_lock2) { _status = st; _err = err ?? ""; }
            if (!string.IsNullOrEmpty(err)) AppLog.Write("update: " + st + " " + err);
        }

        /// <summary>前端每 500ms 拉一次</summary>
        [JavascriptInterface]
        [Export("progress")]
        public string Progress()
        {
            lock (_lock2)
            {
                var pct = (_total > 0) ? (int)(_done * 100 / _total) : 0;
                double speed = 0;
                var now = Java.Lang.JavaSystem.CurrentTimeMillis();
                if (_lastBytes >= 0 && _lastAtMs > 0 && now > _lastAtMs)
                {
                    var db = _done - _lastBytes;
                    var dm = now - _lastAtMs;
                    if (db >= 0 && dm > 0) speed = db * 1000.0 / dm;
                }
                _lastBytes = _done; _lastAtMs = now;
                var eta = (_total > 0 && speed > 1024) ? (long)((_total - _done) / speed) : -1;
                return "{\"status\":\"" + _status + "\",\"done\":" + _done + ",\"total\":" + _total +
                       ",\"pct\":" + pct + ",\"speed\":" + (long)speed + ",\"eta\":" + eta +
                       ",\"msg\":\"" + (_err ?? "").Replace("\"", "'") + "\"}";
            }
        }

        [JavascriptInterface]
        [Export("isBusy")]
        public bool IsBusy()
        {
            lock (_lock2) return _status == "downloading";
        }

        /// <summary>开始下载。expectedSize 由前端从 GitHub API 拿到，用于算进度。</summary>
        [JavascriptInterface]
        [Export("start")]
        public void Start(string url, string fileName, string title, long expectedSize)
        {
            lock (_lock2)
            {
                if (_status == "downloading") return;   // 别重复触发
                _done = 0; _total = expectedSize > 0 ? expectedSize : -1;
                _knownTotal = expectedSize;
                _err = ""; _status = "downloading";
                _lastBytes = -1; _lastAtMs = 0;
            }
            if (string.IsNullOrEmpty(fileName)) fileName = "update.apk";
            if (!fileName.EndsWith(".apk", StringComparison.OrdinalIgnoreCase)) fileName += ".apk";

            var dir = _act.GetExternalFilesDir(global::Android.OS.Environment.DirectoryDownloads)
                      ?? _act.FilesDir;
            if (!dir.Exists()) dir.Mkdirs();
            var target = new Java.IO.File(dir, fileName);
            if (target.Exists()) { try { target.Delete(); } catch { } }
            _destPath = target.AbsolutePath;
            AppLog.Write("update: 目标 " + _destPath + " 预期 " + (_total / 1048576.0).ToString("F1") + "MB");

            _ = Task.Run(() => DownloadAsync(url));
        }

        /// <summary>
        /// 多镜像测速 + 分片并行下载。
        /// 为什么要自己写：DownloadManager 没法测速、不能分片，
        /// 在慢线路下只能干等；实测直连 40KB/s，分片 + 反代能到 1MB/s 以上。
        /// </summary>
        private async Task DownloadAsync(string rawUrl)
        {
            try
            {
                // 1) 探测：每个镜像要 256KB，看谁快
                var cands = new List<(string baseUrl, long measure)> { (rawUrl, 0) };
                foreach (var m in Mirrors)
                {
                    var u = string.Format(m, rawUrl);
                    if (u == rawUrl) continue;
                    cands.Add((u, 0));
                }

                var probes = await Task.WhenAll(cands.Select(async c =>
                {
                    var sw = System.Diagnostics.Stopwatch.StartNew();
                    try
                    {
                        using var req = new HttpRequestMessage(HttpMethod.Get, c.baseUrl);
                        req.Headers.Range = new System.Net.Http.Headers.RangeHeaderValue(0, 262143);
                        using var r = await Http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead);
                        if (!r.IsSuccessStatusCode) return (c.baseUrl, 0L);
                        var buf = await r.Content.ReadAsByteArrayAsync();
                        sw.Stop();
                        var bps = sw.Elapsed.TotalSeconds > 0 ? (long)(buf.Length / sw.Elapsed.TotalSeconds) : 0;
                        AppLog.Write("update: 镜像 " + Short(c.baseUrl) + " → " + (bps / 1024) + " KB/s");
                        return (c.baseUrl, bps);
                    }
                    catch { return (c.baseUrl, 0L); }
                }));

                var ordered = probes.OrderByDescending(x => x.Item2).ToList();
                var primary = ordered[0].Item2 > 0 ? ordered[0].baseUrl : rawUrl;
                AppLog.Write("update: 选用 " + Short(primary));

                // 2) 若总量未知，先取一次 HEAD/range 拿长度
                if (_total <= 0)
                {
                    try
                    {
                        using var req = new HttpRequestMessage(HttpMethod.Get, primary);
                        req.Headers.Range = new System.Net.Http.Headers.RangeHeaderValue(0, 0);
                        using var r = await Http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead);
                        var cr = r.Content.Headers.ContentRange;
                        if (cr != null && cr.Length.HasValue) { lock (_lock2) _total = cr.Length.Value; }
                    }
                    catch { }
                }

                // 3) 分片并行：4 片。慢线路下单连接吃不满带宽，多连接能叠加。
                const int Parts = 4;
                var total = _total;
                if (total <= 0)
                {
                    // 拿不到长度就退化成单流
                    await SingleStreamAsync(primary);
                }
                else
                {
                    var partSize = total / Parts;
                    var tasks = new List<Task>();
                    var fs = new FileStream(_destPath, FileMode.Create, FileAccess.Write, FileShare.Write, 81920);
                    fs.SetLength(total);
                    for (int i = 0; i < Parts; i++)
                    {
                        var start = i * partSize;
                        var end = (i == Parts - 1) ? total - 1 : start + partSize - 1;
                        var idx = i;
                        tasks.Add(Task.Run(() => DownloadPartAsync(primary, fs, start, end)));
                    }
                    await Task.WhenAll(tasks);
                    fs.Flush(); fs.Close();
                }

                lock (_lock2) { _done = _total > 0 ? _total : _done; _status = "done"; }
                AppLog.Write("update: 下载完成 " + (_done / 1048576.0).ToString("F1") + "MB");
                InstallApk(_destPath);
            }
            catch (Exception ex)
            {
                SetState("failed", ex.Message);
            }
        }

        private static string Short(string u) => u.Length > 46 ? u.Substring(0, 46) + "…" : u;

        private async Task DownloadPartAsync(string url, FileStream fs, long start, long end)
        {
            // 单片失败就换镜像重试，不要整包重下
            foreach (var m in Mirrors)
            {
                var tryUrl = string.Format(m, url);
                if (m == "{0}") tryUrl = url;
                if (tryUrl != url && m != "{0}") { /* 已是镜像前缀 */ }
                try
                {
                    using var req = new HttpRequestMessage(HttpMethod.Get, tryUrl == "{0}" ? url : tryUrl);
                    req.Headers.Range = new System.Net.Http.Headers.RangeHeaderValue(start, end);
                    using var r = await Http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead);
                    r.EnsureSuccessStatusCode();
                    using var src = await r.Content.ReadAsStreamAsync();
                    var buf = new byte[65536];
                    var pos = start;
                    int n;
                    while ((n = await src.ReadAsync(buf, 0, buf.Length)) > 0)
                    {
                        lock (fs) { fs.Position = pos; fs.Write(buf, 0, n); }
                        pos += n;
                        lock (_lock2) _done += n;
                    }
                    return;
                }
                catch (Exception ex)
                {
                    AppLog.Write("update: 分片 " + start + " 失败(" + Short(tryUrl) + "): " + ex.Message);
                }
            }
            throw new Exception("分片 " + start + " 全部镜像失败");
        }

        private async Task SingleStreamAsync(string url)
        {
            using var req = new HttpRequestMessage(HttpMethod.Get, url);
            using var r = await Http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead);
            r.EnsureSuccessStatusCode();
            using var src = await r.Content.ReadAsStreamAsync();
            using var dst = File.Create(_destPath);
            var buf = new byte[65536];
            int n;
            while ((n = await src.ReadAsync(buf, 0, buf.Length)) > 0)
            {
                await dst.WriteAsync(buf, 0, n);
                lock (_lock2) _done += n;
            }
        }

        /// <summary>装包：PackageInstaller 会话，纯 C# 调系统 API，不需要 FileProvider</summary>
        private void InstallApk(string path)
        {
            try
            {
                var apk = new Java.IO.File(path);
                if (!apk.Exists()) { SetState("failed", "安装包不存在"); return; }
                var pi = _act.PackageManager.PackageInstaller;
                var sp = new global::Android.Content.PM.PackageInstaller.SessionParams(
                    global::Android.Content.PM.PackageInstallMode.FullInstall);
                var sid = pi.CreateSession(sp);
                using (var session = pi.OpenSession(sid))
                {
                    using (var input = new Java.IO.FileInputStream(apk))
                    // 文件名必须带 .apk，否则系统 PackageParser 报 Failed to parse
                    using (var outStream = session.OpenWrite("cz_update.apk", 0, apk.Length()))
                    {
                        var buf = new byte[65536];
                        int n;
                        while ((n = input.Read(buf)) > 0) outStream.Write(buf, 0, n);
                        session.Fsync(outStream);
                    }
                    var intent = new Intent(_act, typeof(MainActivity));
                    intent.SetAction("cz.install.result");
                    var flags = PendingIntentFlags.UpdateCurrent;
                    if (Build.VERSION.SdkInt >= BuildVersionCodes.S) flags |= PendingIntentFlags.Mutable;
                    var pi2 = PendingIntent.GetActivity(_act, sid, intent, flags);
                    session.Commit(pi2.IntentSender);
                }
                AppLog.Write("update: 已提交安装 session=" + sid);
                try
                {
                    var restart = _act.PackageManager.GetLaunchIntentForPackage(_act.PackageName);
                    if (restart != null)
                    {
                        restart.AddFlags(ActivityFlags.NewTask | ActivityFlags.ClearTop);
                        var rf = PendingIntentFlags.CancelCurrent;
                        if (Build.VERSION.SdkInt >= BuildVersionCodes.S) rf |= PendingIntentFlags.Mutable;
                        var ri = PendingIntent.GetActivity(_act, 0, restart, rf);
                        var alarm = (AlarmManager)_act.GetSystemService(Context.AlarmService);
                        alarm.Set(AlarmType.Rtc, Java.Lang.JavaSystem.CurrentTimeMillis() + 3000, ri);
                    }
                }
                catch { }
            }
            catch (Exception ex) { SetState("failed", "安装失败：" + ex.Message); }
        }
    }
}

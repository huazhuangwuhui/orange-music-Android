using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.Json.Nodes;
using System.Threading;
using System.Threading.Tasks;

namespace OrangeJuiceMusic.Engine.Sources
{
    /// <summary>
    /// 下载管理：把某首歌的音源流式落盘，跟踪进度，并支持边下边播（Range）。
    ///
    /// 与旧引擎 download-core.js 对应，但有两处刻意改好：
    ///   1. 边收边写文件，不再把整个音频攒在内存里再写出（几百 MB 的歌以前会顶满内存）
    ///   2. 补上 QQ 音源分支 —— 旧版只认云端与视频源，QQ 的歌会被当成视频 id 去查，必然失败
    /// </summary>
    internal sealed class DownloadManager : ICzSource, IDisposable
    {
        private static readonly HttpClient Http = new(new SocketsHttpHandler
        {
            AllowAutoRedirect = true,
            AutomaticDecompression = DecompressionMethods.All,
            ConnectTimeout = TimeSpan.FromSeconds(10),
            PooledConnectionLifetime = TimeSpan.FromMinutes(5),
            UseProxy = false
        })
        { Timeout = Timeout.InfiniteTimeSpan };

        private readonly SourceA _cloud;
        private readonly SourceC _qq;
        private readonly List<JsonObject> _tasks = new();
        private readonly ConcurrentDictionary<string, bool> _cancelled = new();
        private readonly object _lock = new();

        private static string DlDir => Path.Combine(CzPaths.DataDir, "downloads");
        private static string StateFile => Path.Combine(CzPaths.DataDir, "downloads.json");

        public string SourceId => "dl";

        public DownloadManager(SourceA cloud, SourceC qq)
        {
            _cloud = cloud;
            _qq = qq;
            try { Directory.CreateDirectory(DlDir); } catch { }
            Load();
        }

        /* ================= 持久化 ================= */

        private void Load()
        {
            try
            {
                if (!File.Exists(StateFile)) return;
                var node = CloudHttp.ParseJson(File.ReadAllText(StateFile));
                if (node is not JsonArray arr) return;
                lock (_lock)
                    foreach (var t in arr)
                        if (t is JsonObject o) _tasks.Add((JsonObject)o.DeepClone());
            }
            catch { }
        }

        private void Persist()
        {
            try
            {
                var arr = new JsonArray();
                lock (_lock) foreach (var t in _tasks) arr.Add(t.DeepClone());
                Directory.CreateDirectory(CzPaths.DataDir);
                File.WriteAllText(StateFile, arr.ToJsonString(), new UTF8Encoding(false));
            }
            catch { }
        }

        private JsonObject FindTask(string id)
        {
            lock (_lock) return _tasks.FirstOrDefault(t => J.Str(t, "id") == id);
        }

        private static string SafeName(string s)
        {
            var t = Path.GetInvalidFileNameChars().Aggregate(s ?? "", (cur, c) => cur.Replace(c, '_'));
            t = System.Text.RegularExpressions.Regex.Replace(t, @"\s+", " ").Trim();
            return t.Length > 80 ? t.Substring(0, 80) : (t.Length == 0 ? "未命名" : t);
        }

        /* ================= 取音源地址 ================= */

        private async Task<(string url, string referer, string quality)> ResolveUrlAsync(JsonNode song)
        {
            var id = J.Str(song, "id");
            var src = J.Str(song, "source");
            if (src.Length == 0) src = id.StartsWith("nc-", StringComparison.Ordinal) ? "netease" : "bili";

            if (src == "netease" || src == "nc")
            {
                var r = await _cloud.ResolveAudioAsync(id, J.Str(song, "level", "exhigh"));
                if (J.Num(r, "code", -1) != 0) throw new Exception(J.Str(r, "message", "取播放地址失败"));
                var url = J.Str(r, "url");
                if (url.Length == 0) throw new Exception("取播放地址失败");
                return (url, "https://music.163.com/", J.Str(r, "quality"));
            }

            if (src == "qq")
            {
                var r = await _qq.ResolveAudioAsync(id);
                if (J.Num(r, "code", -1) != 0) throw new Exception(J.Str(r, "message", "取播放地址失败"));
                var url = J.Str(r, "url");
                if (url.Length == 0) throw new Exception("取播放地址失败");
                return (url, "https://y.qq.com/", J.Str(r, "quality"));
            }

            // 视频源：直接问原始接口拿 dash 音频里码率最高的一条（不走本地代理，少一层转发）
            var bvid = id;
            var cid = J.Str(song, "cid");

            if (cid.Length == 0)
            {
                var v = await HttpGetJsonAsync("https://api.bilibili.com/x/web-interface/view?bvid=" + bvid,
                    "https://www.bilibili.com/");
                cid = J.Str(v, "data.cid");
                if (cid.Length == 0) throw new Exception("视频信息获取失败");
            }

            var p = await HttpGetJsonAsync("https://api.bilibili.com/x/player/playurl?bvid=" + bvid
                + "&cid=" + cid + "&qn=80&fnval=16&fnver=0&fourk=1", "https://www.bilibili.com/");

            string bestUrl = null;
            long bestBw = -1;
            if (J.At(p, "data.dash.audio") is JsonArray audio)
                foreach (var a in audio)
                {
                    var u = J.Str(a, "baseUrl");
                    if (u.Length == 0) u = J.Str(a, "base_url");
                    if (u.Length == 0) continue;
                    var bw = J.Num(a, "bandwidth");
                    if (bw > bestBw) { bestBw = bw; bestUrl = u; }
                }

            if (string.IsNullOrEmpty(bestUrl)) throw new Exception("该视频没有可用音频流");
            return (bestUrl, "https://www.bilibili.com/", (Math.Max(0, bestBw) / 1000) + " kbps");
        }

        private static async Task<JsonNode> HttpGetJsonAsync(string url, string referer)
        {
            using var req = new HttpRequestMessage(HttpMethod.Get, url);
            req.Headers.TryAddWithoutValidation("User-Agent", CzPaths.Ua);
            req.Headers.TryAddWithoutValidation("Referer", referer);
            using var r = await Http.SendAsync(req);
            var text = await r.Content.ReadAsStringAsync();
            return CloudHttp.ParseJson(text);
        }

        /* ================= 下载 ================= */

        public JsonObject Start(JsonNode song)
        {
            var id = Guid.NewGuid().ToString("N").Substring(0, 16);
            var songId = J.Str(song, "id");

            var task = new JsonObject
            {
                ["id"] = id,
                ["songId"] = songId,
                ["title"] = J.Str(song, "title"),
                ["author"] = J.Str(song, "author"),
                ["source"] = J.Str(song, "source", songId.StartsWith("nc-", StringComparison.Ordinal) ? "netease" : "bili"),
                ["pic"] = J.Str(song, "pic"),
                ["status"] = "preparing",
                ["progress"] = 0,
                ["bytes"] = 0,
                ["total"] = 0,
                ["file"] = "",
                ["error"] = "",
                ["at"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
            };

            lock (_lock) _tasks.Insert(0, task);
            Persist();

            _ = Task.Run(() => RunAsync(task, song));
            return task;
        }

        private async Task RunAsync(JsonObject task, JsonNode song)
        {
            var id = J.Str(task, "id");
            try
            {
                var (url, referer, quality) = await ResolveUrlAsync(song);

                task["status"] = "downloading";
                task["quality"] = quality;
                Persist();

                var ext = url.Contains(".flac", StringComparison.OrdinalIgnoreCase) ? "flac" : "m4a";
                var baseName = SafeName(J.Str(song, "title")) + " - " + SafeName(J.Str(song, "author", "未知"));
                var file = Path.Combine(DlDir, baseName + "." + ext);

                using var req = new HttpRequestMessage(HttpMethod.Get, url);
                req.Headers.TryAddWithoutValidation("User-Agent", CzPaths.Ua);
                req.Headers.TryAddWithoutValidation("Referer", referer);

                using var resp = await Http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead);
                if (!resp.IsSuccessStatusCode)
                    throw new Exception("音源请求失败 " + (int)resp.StatusCode);

                var total = resp.Content.Headers.ContentLength ?? 0;
                task["total"] = total;
                Persist();

                long received = 0;
                long lastPersist = 0;
                var buffer = new byte[81920];

                Directory.CreateDirectory(DlDir);
                using (var fs = new FileStream(file, FileMode.Create, FileAccess.Write, FileShare.None, 81920, true))
                using (var body = await resp.Content.ReadAsStreamAsync())
                {
                    int n;
                    while ((n = await body.ReadAsync(buffer, 0, buffer.Length)) > 0)
                    {
                        if (_cancelled.TryRemove(id, out _))
                        {
                            fs.Close();
                            try { File.Delete(file); } catch { }
                            task["status"] = "cancelled";
                            Persist();
                            return;
                        }

                        await fs.WriteAsync(buffer, 0, n);
                        received += n;
                        task["bytes"] = received;
                        task["progress"] = total > 0
                            ? Math.Min(100, (int)Math.Round(received * 100.0 / total))
                            : Math.Min(99, (int)(received / 1024 / 1024));

                        // 每 512KB 落一次盘，避免频繁 IO
                        if (received - lastPersist >= 512 * 1024) { lastPersist = received; Persist(); }
                    }
                }

                // 同名元数据，方便外部工具识别
                var meta = new JsonObject
                {
                    ["title"] = J.Str(song, "title"),
                    ["author"] = J.Str(song, "author"),
                    ["source"] = J.Str(task, "source"),
                    ["id"] = J.Str(song, "id"),
                    ["quality"] = quality,
                    ["downloadedAt"] = DateTimeOffset.UtcNow.ToString("o")
                };
                try { File.WriteAllText(Path.Combine(DlDir, baseName + ".json"), meta.ToJsonString(), new UTF8Encoding(false)); } catch { }

                task["file"] = file;
                task["status"] = "done";
                task["progress"] = 100;
                task["bytes"] = received;
                Persist();
            }
            catch (Exception ex)
            {
                task["status"] = "error";
                task["error"] = string.IsNullOrEmpty(ex.Message) ? "下载失败" : ex.Message;
                Persist();
            }
        }

        /* ================= 路由 ================= */

        public async Task<bool> HandleAsync(CzRequest req, string p, CzResponse res)
        {
            if (!p.StartsWith("/api/dl/", StringComparison.Ordinal)) return false;

            switch (p)
            {
                case "/api/dl/list":
                {
                    var arr = new JsonArray();
                    lock (_lock) foreach (var t in _tasks) arr.Add(t.DeepClone());
                    res.SetJson(new JsonObject { ["code"] = 0, ["list"] = arr });
                    return true;
                }

                case "/api/dl/start":
                {
                    if (req.Method != "POST") { res.SetJson(new JsonObject { ["code"] = -1, ["message"] = "需要 POST" }); return true; }
                    var body = req.BodyJson();
                    if (body == null) { res.SetJson(new JsonObject { ["code"] = -1, ["message"] = "请求体不是 JSON" }); return true; }
                    var task = Start(body);
                    res.SetJson(new JsonObject { ["code"] = 0, ["task"] = task.DeepClone() });
                    return true;
                }

                case "/api/dl/cancel":
                {
                    var id = req.Q("id");
                    if (!string.IsNullOrEmpty(id)) _cancelled[id] = true;
                    res.SetJson(new JsonObject { ["code"] = 0 });
                    return true;
                }

                case "/api/dl/remove":
                {
                    var id = req.Q("id");
                    var t = FindTask(id);
                    if (t != null)
                    {
                        var f = J.Str(t, "file");
                        if (f.Length > 0) { try { File.Delete(f); } catch { } }
                        lock (_lock) _tasks.RemoveAll(x => J.Str(x, "id") == id);
                        Persist();
                    }
                    res.SetJson(new JsonObject { ["code"] = 0 });
                    return true;
                }

                case "/api/dl/file":
                {
                    var t = FindTask(req.Q("id"));
                    var f = t == null ? "" : J.Str(t, "file");
                    if (f.Length == 0 || !File.Exists(f))
                    {
                        res.SetText("文件不存在", "text/plain; charset=utf-8", 404);
                        return true;
                    }

                    var info = new FileInfo(f);
                    var range = req.Header("Range");
                    res.SetHeader("Content-Type", "audio/mp4");
                    res.SetHeader("Accept-Ranges", "bytes");

                    if (!string.IsNullOrEmpty(range))
                    {
                        var m = System.Text.RegularExpressions.Regex.Match(range, @"bytes=(\d+)-(\d*)");
                        long start = 0, end = info.Length - 1;
                        if (m.Success)
                        {
                            long.TryParse(m.Groups[1].Value, out start);
                            if (m.Groups[2].Value.Length > 0) long.TryParse(m.Groups[2].Value, out end);
                        }
                        if (end >= info.Length) end = info.Length - 1;
                        if (start > end) start = 0;

                        res.Status = 206;
                        res.SetHeader("Content-Range", "bytes " + start + "-" + end + "/" + info.Length);
                        res.ContentLength = end - start + 1;
                        res.Body = new FileStream(f, FileMode.Open, FileAccess.Read, FileShare.ReadWrite, 81920, true);
                        res.Body.Seek(start, SeekOrigin.Begin);
                    }
                    else
                    {
                        res.Status = 200;
                        res.ContentLength = info.Length;
                        res.Body = new FileStream(f, FileMode.Open, FileAccess.Read, FileShare.ReadWrite, 81920, true);
                    }
                    res.Started = true;
                    return true;
                }
            }
            return false;
        }

        public void Dispose() { }
    }
}

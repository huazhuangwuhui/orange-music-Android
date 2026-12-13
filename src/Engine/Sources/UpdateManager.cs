using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

namespace OrangeJuiceMusic.Engine.Sources
{
    /// <summary>
    /// 应用内更新：从 GitHub Release 把 .msix 下载到本地，最后一步安装交给宿主（会弹 UAC）。
    ///
    /// 下载策略（都是实测踩出来的，别随意改）：
    ///   · 先并发测速排名可用线路；GitHub 直连在国内常常 0.1~0.3MB/s，甚至卡死，
    ///     所以先试几个公共镜像，最后兜底直连
    ///   · 少连接、大分块：1MB×48 线程会被公共镜像按连接数限流（失败率 80%+），
    ///     改成 6 线程、每线程领 8MB 区间、区间内 1MB 流水，失败立刻换源
    ///   · 进度只看「实际落盘字节」，天然单调递增，不会倒退
    ///   · 结束校验区间覆盖完整 + 文件大小相符，缺一块就判失败（避免装到半截包）
    /// </summary>
    internal sealed class UpdateManager : ICzSource
    {
        private const string Ua = "OrangeJuiceMusic-Updater";
        private const int Threads = 6;
        private const long SliceSize = 8 * 1024 * 1024;
        private const long StreamChunk = 1024 * 1024;
        private const int ChunkTimeoutMs = 40000;
        private const long ProbeBytes = 256 * 1024;

        private static readonly string[] Mirrors =
        {
            "https://ghfast.top/",
            "https://gh-proxy.com/",
            "https://ghproxy.net/"
        };

        private static readonly HttpClient Http = new(new SocketsHttpHandler
        {
            AllowAutoRedirect = true,
            AutomaticDecompression = DecompressionMethods.All,
            ConnectTimeout = TimeSpan.FromSeconds(15),
            MaxConnectionsPerServer = 16,
            PooledConnectionLifetime = TimeSpan.FromMinutes(5),
            UseProxy = false
        })
        { Timeout = Timeout.InfiniteTimeSpan };

        private readonly object _lock = new();
        private readonly ConcurrentDictionary<string, (int fails, long deadAt)> _health = new();
        // 记录每块落盘的 [start, end]，收尾时校验区间连续覆盖（最后一块可能不满）
        private readonly ConcurrentDictionary<long, long> _written = new();

        private JsonObject _state;
        private CancellationTokenSource _cts;
        private long _received;

        private static string StateFile => Path.Combine(CzPaths.DataDir, "update-state.json");
        private static string DlDir => Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Downloads");

        public string SourceId => "update";

        public UpdateManager()
        {
            Load();
            HealStaleState();
        }

        private static JsonObject EmptyState() => new()
        {
            ["status"] = "idle",
            ["progress"] = 0,
            ["received"] = 0,
            ["total"] = 0,
            ["file"] = "",
            ["tag"] = "",
            ["message"] = "",
            ["at"] = 0
        };

        private void Load()
        {
            _state = EmptyState();
            try
            {
                if (!File.Exists(StateFile)) return;
                if (CloudHttp.ParseJson(File.ReadAllText(StateFile)) is JsonObject o)
                    foreach (var kv in o) _state[kv.Key] = kv.Value?.DeepClone();
            }
            catch { }
        }

        /// <summary>
        /// 残留状态自愈。进程退出时正在下载，磁盘上会留下 status=downloading，
        /// 下次启动读回来就以为还在下载，界面永远卡在「正在选择最快的下载线路… 0%」。
        /// 另外「装好了却还留着 ready」会让应用每次启动都弹安装窗，这里一起清掉。
        /// </summary>
        private void HealStaleState()
        {
            var status = J.Str(_state, "status");
            if (status == "downloading" || status == "error") { Reset(); return; }

            if (status != "ready") return;

            var file = J.Str(_state, "file");
            if (file.Length == 0 || !File.Exists(file)) { Reset(); return; }

            var cur = ReadCurrentVersion();
            var tag = Regex.Replace(J.Str(_state, "tag"), "^v", "", RegexOptions.IgnoreCase);
            if (cur.Length > 0 && tag.Length > 0 && cur == tag) Reset();
        }

        private void Reset()
        {
            lock (_lock) _state = EmptyState();
            try { if (File.Exists(StateFile)) File.Delete(StateFile); } catch { }
        }

        /// <summary>当前运行版本（打包时 version.txt 会复制进 engine 目录）</summary>
        private static string ReadCurrentVersion()
        {
            try
            {
                var engineDir = Path.GetDirectoryName(CzPaths.WebRoot.TrimEnd(Path.DirectorySeparatorChar));
                foreach (var f in new[]
                         {
                             engineDir == null ? null : Path.Combine(engineDir, "version.txt"),
                             Path.Combine(AppContext.BaseDirectory, "version.txt")
                         })
                {
                    if (string.IsNullOrEmpty(f) || !File.Exists(f)) continue;
                    var v = File.ReadAllText(f).Trim();
                    if (v.Length > 0) return Regex.Replace(v, "^v", "", RegexOptions.IgnoreCase);
                }
            }
            catch { }
            return "";
        }

        private void Persist()
        {
            try
            {
                Directory.CreateDirectory(CzPaths.DataDir);
                JsonObject snapshot;
                lock (_lock) snapshot = (JsonObject)_state.DeepClone();
                File.WriteAllText(StateFile, snapshot.ToJsonString(), new UTF8Encoding(false));
            }
            catch { }
        }

        private JsonObject GetState()
        {
            lock (_lock) return (JsonObject)_state.DeepClone();
        }

        private void Set(string key, JsonNode value)
        {
            lock (_lock) _state[key] = value;
        }

        /* ================= 查版本 ================= */

        private static string MsixName(string ver) => "OrangeJuiceMusic_" + ver + "_x64.msix";

        private static async Task<string> LatestTagByFeedAsync(string repoEnc)
        {
            using var req = new HttpRequestMessage(HttpMethod.Get,
                "https://github.com/" + repoEnc + "/releases.atom");
            req.Headers.TryAddWithoutValidation("User-Agent", Ua);
            req.Headers.TryAddWithoutValidation("Accept", "application/atom+xml,application/xml");

            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(25));
            using var r = await Http.SendAsync(req, cts.Token);
            if (!r.IsSuccessStatusCode) throw new Exception("GitHub 返回 " + (int)r.StatusCode);

            var xml = await r.Content.ReadAsStringAsync();
            // entry id 形如：tag:github.com,2008:Repository/1492971211/v1.4.5.0
            var m = Regex.Match(xml, @"<entry>[\s\S]*?<id>tag:github\.com,\d+:[^<]*?/([^</]+)</id>");
            if (!m.Success) throw new Exception("订阅源里没有可用版本");
            return m.Groups[1].Value.Trim();
        }

        private static async Task<JsonNode> LatestByApiAsync(string repoEnc)
        {
            using var req = new HttpRequestMessage(HttpMethod.Get,
                "https://api.github.com/repos/" + repoEnc + "/releases/latest");
            req.Headers.TryAddWithoutValidation("User-Agent", Ua);
            req.Headers.TryAddWithoutValidation("Accept", "application/vnd.github+json");

            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(15));
            using var r = await Http.SendAsync(req, cts.Token);

            if ((int)r.StatusCode == 404) throw new Exception("仓库或 Release 不存在");
            if ((int)r.StatusCode == 403 || (int)r.StatusCode == 429)
                throw new Exception("GitHub 访问过于频繁（HTTP " + (int)r.StatusCode + "），请稍后重试");
            if (!r.IsSuccessStatusCode) throw new Exception("GitHub 返回 " + (int)r.StatusCode);

            return CloudHttp.ParseJson(await r.Content.ReadAsStringAsync());
        }

        /// <summary>
        /// 两路并发：Atom 订阅源（不限流但慢）与 api（快但可能 403/429），先成功的赢。
        /// 直接打 api 反复调试极易吃 60 次/小时的限额。
        /// </summary>
        private static async Task<JsonNode> GhAsync(string repo)
        {
            // 不能整体 EscapeDataString：会把 owner/repo 里的斜杠编码成 %2F，GitHub 直接 404
            var enc = repo.Trim();
            var feedTask = LatestTagByFeedAsync(enc);
            var apiTask = LatestByApiAsync(enc);
            Exception last = null;

            for (int round = 0; round < 2; round++)
            {
                var pending = new List<Task>();
                if (feedTask != null) pending.Add(feedTask);
                if (apiTask != null) pending.Add(apiTask);
                if (pending.Count == 0) break;

                var done = await Task.WhenAny(pending);
                try
                {
                    if (done == apiTask) return await apiTask;

                    var tag = await feedTask;
                    var ver = Regex.Replace(tag ?? "", "^v", "", RegexOptions.IgnoreCase);
                    return new JsonObject
                    {
                        ["tag_name"] = tag,
                        ["name"] = "橙汁音乐 " + ver,
                        ["body"] = "",
                        ["assets"] = new JsonArray
                        {
                            new JsonObject
                            {
                                ["name"] = MsixName(ver),
                                ["size"] = 0,
                                ["browser_download_url"] = "https://github.com/" + enc + "/releases/download/"
                                                           + tag + "/" + MsixName(ver)
                            }
                        }
                    };
                }
                catch (Exception ex)
                {
                    last = ex;
                    if (done == feedTask) feedTask = null; else apiTask = null;
                }
            }

            throw new Exception(last?.Message ?? "无法访问 GitHub 更新源");
        }

        /* ================= 源健康度 ================= */

        private bool Alive(string url) =>
            !_health.TryGetValue(url, out var h) || h.deadAt == 0
            || DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - h.deadAt > 90000;

        private void MarkFail(string url)
        {
            var h = _health.TryGetValue(url, out var cur) ? cur : (fails: 0, deadAt: 0L);
            h.fails++;
            if (h.fails >= 2) { h.deadAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(); h.fails = 0; }
            _health[url] = h;
        }

        private void MarkOk(string url) => _health[url] = (0, 0);

        /* ================= 下载 ================= */

        private static async Task<byte[]> FetchChunkAsync(string url, long start, long end, CancellationToken ct)
        {
            using var req = new HttpRequestMessage(HttpMethod.Get, url);
            req.Headers.TryAddWithoutValidation("User-Agent", Ua);
            req.Headers.TryAddWithoutValidation("Range", "bytes=" + start + "-" + end);

            using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            cts.CancelAfter(ChunkTimeoutMs);

            using var r = await Http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, cts.Token);
            // 必须 206：返回 200 说明该源不支持 Range，按偏移写会拼错
            if ((int)r.StatusCode != 206)
                throw new Exception("下载源不支持分段（HTTP " + (int)r.StatusCode + "）");

            var buf = await r.Content.ReadAsByteArrayAsync(cts.Token);
            var expect = end - start + 1;
            if (buf.Length != expect)
                throw new Exception("分段长度不符 " + buf.Length + "/" + expect);
            return buf;
        }

        private async Task<byte[]> FetchChunkRetryAsync(string url, long start, long end, CancellationToken ct)
        {
            Exception last = null;
            for (int i = 0; i < 3; i++)
            {
                try { return await FetchChunkAsync(url, start, end, ct); }
                catch (Exception ex)
                {
                    last = ex;
                    ct.ThrowIfCancellationRequested();
                    if (i < 2) await Task.Delay(Regex.IsMatch(ex.Message, "429") ? 1200 * (i + 1) : 300 * (i + 1), ct);
                }
            }
            throw last ?? new Exception("分块下载失败");
        }

        /// <summary>并发测速：各源拉 256KB，按速度排序。门槛放到 1/4，慢线路也比「全部淘汰」好。</summary>
        private async Task<List<(string url, double speed, bool partial)>> RankSourcesAsync(List<string> sources)
        {
            var tasks = sources.Select(async url =>
            {
                var t0 = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                try
                {
                    using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(10));
                    using var req = new HttpRequestMessage(HttpMethod.Get, url);
                    req.Headers.TryAddWithoutValidation("User-Agent", Ua);
                    req.Headers.TryAddWithoutValidation("Range", "bytes=0-" + (ProbeBytes - 1));

                    using var r = await Http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, cts.Token);
                    if ((int)r.StatusCode != 206) return (url: (string)null, speed: 0.0, partial: false);

                    long n = 0;
                    var buf = new byte[16384];
                    using var s = await r.Content.ReadAsStreamAsync(cts.Token);
                    while (n < ProbeBytes)
                    {
                        var read = await s.ReadAsync(buf, 0, buf.Length, cts.Token);
                        if (read <= 0) break;
                        n += read;
                    }
                    if (n < ProbeBytes / 4) return (url: (string)null, speed: 0.0, partial: false);

                    var sec = Math.Max(0.2, (DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - t0) / 1000.0);
                    return (url, speed: n / sec, partial: n < ProbeBytes);
                }
                catch { return (url: (string)null, speed: 0.0, partial: false); }
            }).ToList();

            var results = await Task.WhenAll(tasks);
            return results.Where(x => x.url != null)
                .OrderByDescending(x => !x.partial)
                .ThenByDescending(x => x.speed)
                .ToList();
        }

        private static async Task<long> ProbeSizeAsync(string url)
        {
            try
            {
                using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(15));
                using var req = new HttpRequestMessage(HttpMethod.Get, url);
                req.Headers.TryAddWithoutValidation("User-Agent", Ua);
                req.Headers.TryAddWithoutValidation("Range", "bytes=0-0");

                using var r = await Http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, cts.Token);
                var cr = r.Content.Headers.ContentRange?.ToString() ?? "";
                var m = Regex.Match(cr, @"/\s*(\d+)\s*$");
                if (m.Success) return long.Parse(m.Groups[1].Value);
                return r.Content.Headers.ContentLength ?? 0;
            }
            catch { return 0; }
        }

        private async Task DownloadFromAsync(string primary, long total, string dest, List<string> fallbacks, CancellationToken ct)
        {
            if (total <= 0) throw new Exception("无法获取安装包大小");

            var pool = new List<string> { primary };
            pool.AddRange(fallbacks.Where(u => u != primary));

            long cursor = 0;
            Interlocked.Exchange(ref _received, 0);

            Directory.CreateDirectory(Path.GetDirectoryName(dest)!);

            using var handle = File.OpenHandle(dest, FileMode.Create, FileAccess.Write, FileShare.None, FileOptions.Asynchronous);
            RandomAccess.SetLength(handle, total);

            var lastPersist = 0L;
            var speedAt = DateTimeOffset.UtcNow;
            var speedBytes = 0L;

            string Pick()
            {
                var live = pool.Where(Alive).ToList();
                if (live.Count == 0) live = pool;
                return live[Random.Shared.Next(live.Count)];
            }

            async Task WorkerAsync()
            {
                while (true)
                {
                    ct.ThrowIfCancellationRequested();

                    var sliceStart = Interlocked.Read(ref cursor);
                    if (sliceStart >= total) return;
                    Interlocked.Exchange(ref cursor, sliceStart + SliceSize);
                    var sliceEnd = Math.Min(sliceStart + SliceSize - 1, total - 1);

                    for (long pos = sliceStart; pos <= sliceEnd;)
                    {
                        ct.ThrowIfCancellationRequested();
                        var end = Math.Min(pos + StreamChunk - 1, sliceEnd);

                        byte[] buf = null;
                        Exception lastErr = null;
                        var attempts = Math.Max(3, pool.Count * 2);

                        for (int attempt = 0; attempt < attempts && buf == null; attempt++)
                        {
                            var u = Pick();
                            try { buf = await FetchChunkRetryAsync(u, pos, end, ct); MarkOk(u); }
                            catch (Exception ex)
                            {
                                ct.ThrowIfCancellationRequested();
                                lastErr = ex;
                                MarkFail(u);
                            }
                        }
                        if (buf == null) throw lastErr ?? new Exception("分块下载失败");

                        await RandomAccess.WriteAsync(handle, buf.AsMemory(), pos, ct);
                        _written[pos] = end;

                        var totalReceived = Interlocked.Add(ref _received, buf.Length);
                        Set("received", totalReceived);
                        Set("progress", Math.Min(99, (int)(totalReceived * 100.0 / total)));

                        var now = DateTimeOffset.UtcNow;
                        if ((now - speedAt).TotalSeconds >= 2)
                        {
                            var mbps = (totalReceived - speedBytes) / 1048576.0 / (now - speedAt).TotalSeconds;
                            if (mbps > 0.05)
                            {
                                var msg = Regex.Replace(J.Str(GetState(), "message"), "（.*$", "");
                                Set("message", msg + "（" + mbps.ToString("0.0") + " MB/s）");
                            }
                            speedAt = now;
                            speedBytes = totalReceived;
                        }

                        if (totalReceived - lastPersist >= 1048576) { lastPersist = totalReceived; Persist(); }
                        pos = end + 1;
                    }
                }
            }

            _written.Clear();
            var workers = Enumerable.Range(0, Threads).Select(_ => WorkerAsync()).ToArray();
            await Task.WhenAll(workers);

            // 校验：区间必须从 0 连续覆盖到末尾，缺一块都不行
            long next = 0;
            foreach (var kv in _written.OrderBy(x => x.Key))
            {
                if (kv.Key != next) throw new Exception("下载数据不完整（缺口位于 " + next + "）");
                next = kv.Value + 1;
            }
            if (next != total) throw new Exception("下载数据不完整（" + next + "/" + total + "）");
            var size = RandomAccess.GetLength(handle);
            if (size != total) throw new Exception("文件大小不符 " + size + "/" + total);
        }

        private async Task DownloadAssetAsync(string assetName, string downloadUrl, CancellationToken ct)
        {
            var dest = Path.Combine(DlDir, Path.GetFileName(assetName));

            // 加速源优先，最后直连兜底
            var all = Mirrors.Select(m => m + downloadUrl).Concat(new[] { downloadUrl }).ToList();
            var sources = all.Where(Alive).ToList();

            Set("message", "正在选择最快的下载线路…");
            Persist();

            var ranked = await RankSourcesAsync(sources.Count > 0 ? sources : all);
            if (ranked.Count == 0)
                throw new Exception("当前网络连不上任何下载线路（GitHub 与镜像均不可达），请稍后重试或换网络");

            MarkOk(ranked[0].url);

            var primary = ranked[0].url;
            var fallbacks = ranked.Skip(1).Select(x => x.url).ToList();
            var host = new Uri(primary).Host;

            Set("message", "多线程下载中 · " + host);
            Set("total", 0);
            Persist();

            var total = 0L;
            foreach (var u in new[] { primary }.Concat(fallbacks))
            {
                total = await ProbeSizeAsync(u);
                if (total > 0) break;
            }
            if (total <= 0) throw new Exception("无法获取安装包大小");

            Set("total", total);
            Persist();

            try
            {
                await DownloadFromAsync(primary, total, dest, fallbacks, ct);
            }
            catch
            {
                try { if (File.Exists(dest)) File.Delete(dest); } catch { }
                throw;
            }

            Set("status", "ready");
            Set("progress", 100);
            Set("file", dest);
            Set("message", "下载完成，点击安装");
            Persist();
        }

        private JsonObject StartDownload(string repo)
        {
            lock (_lock)
            {
                if (J.Str(_state, "status") == "downloading") return (JsonObject)_state.DeepClone();
            }

            Reset();
            Set("status", "downloading");
            Set("message", "准备下载…");
            Set("at", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
            Persist();

            _cts?.Dispose();
            _cts = new CancellationTokenSource();
            var ct = _cts.Token;

            _ = Task.Run(async () =>
            {
                try
                {
                    var rel = await GhAsync(repo);
                    var tag = Regex.Replace(J.Str(rel, "tag_name"), "^v", "", RegexOptions.IgnoreCase);
                    Set("tag", tag);

                    JsonNode asset = null;
                    if (J.At(rel, "assets") is JsonArray assets)
                        asset = assets.FirstOrDefault(a => Regex.IsMatch(J.Str(a, "name"), @"\.msix$", RegexOptions.IgnoreCase));
                    if (asset == null) throw new Exception("该版本没有 .msix 安装包附件");

                    var name = J.Str(asset, "name");
                    var url = J.Str(asset, "browser_download_url");
                    Set("total", J.Num(asset, "size"));
                    await DownloadAssetAsync(name, url, ct);
                }
                catch (Exception ex)
                {
                    if (ct.IsCancellationRequested) { Set("status", "idle"); Set("message", ""); }
                    else
                    {
                        Set("status", "error");
                        Set("message", string.IsNullOrEmpty(ex.Message) ? "下载失败" : ex.Message);
                    }
                    Persist();
                }
            });

            return GetState();
        }

        private void SetIdle()
        {
            try { _cts?.Cancel(); } catch { }
            Reset();
        }

        /* ================= 路由 ================= */

        private static bool ValidRepo(string repo) => Regex.IsMatch(repo ?? "", @"^[\w.-]+/[\w.-]+$");

        public async Task<bool> HandleAsync(CzRequest req, string p, CzResponse res)
        {
            if (!p.StartsWith("/api/update/", StringComparison.Ordinal)) return false;

            var repo = (req.Q("repo") ?? "").Trim();

            switch (p)
            {
                case "/api/update/check":
                {
                    if (!ValidRepo(repo)) { res.SetJson(new JsonObject { ["ok"] = false, ["message"] = "仓库格式应为 owner/repo" }); return true; }
                    try
                    {
                        // 不能整体 EscapeDataString：会把 owner/repo 里的斜杠编码成 %2F，GitHub 直接 404
            var enc = repo.Trim();
                        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(20));
                        using var apiReq = new HttpRequestMessage(HttpMethod.Get,
                            "https://api.github.com/repos/" + enc + "/releases/latest");
                        apiReq.Headers.TryAddWithoutValidation("User-Agent", Ua);
                        apiReq.Headers.TryAddWithoutValidation("Accept", "application/vnd.github+json");
                        using var r = await Http.SendAsync(apiReq, cts.Token);

                        var code = (int)r.StatusCode;
                        if (code == 404)
                        {
                            // 仓库存在但没发过 Release → 区分提示，避免用户以为填错地址
                            try
                            {
                                using var rr = await Http.GetAsync("https://api.github.com/repos/" + enc);
                                if (rr.IsSuccessStatusCode)
                                {
                                    res.SetJson(new JsonObject { ["ok"] = false, ["message"] = "仓库已找到，但还没有发布版本（暂无 Release）" });
                                    return true;
                                }
                            }
                            catch { }
                            res.SetJson(new JsonObject { ["ok"] = false, ["message"] = "仓库不存在或无法访问" });
                            return true;
                        }
                        if (!r.IsSuccessStatusCode)
                        {
                            res.SetJson(new JsonObject { ["ok"] = false, ["message"] = "GitHub 返回 " + code });
                            return true;
                        }

                        var rel = CloudHttp.ParseJson(await r.Content.ReadAsStringAsync());
                        var tag = Regex.Replace(J.Str(rel, "tag_name"), "^v", "", RegexOptions.IgnoreCase);
                        JsonNode asset = null;
                        if (J.At(rel, "assets") is JsonArray arr)
                            asset = arr.FirstOrDefault(a => Regex.IsMatch(J.Str(a, "name"), @"\.msix$", RegexOptions.IgnoreCase));

                        var body = J.Str(rel, "body");
                        res.SetJson(new JsonObject
                        {
                            ["ok"] = true,
                            ["tag"] = tag,
                            ["name"] = J.Str(rel, "name"),
                            ["body"] = body.Length > 2000 ? body.Substring(0, 2000) : body,
                            ["page"] = J.Str(rel, "html_url"),
                            ["downloadUrl"] = asset == null ? "" : J.Str(asset, "browser_download_url"),
                            ["publishedAt"] = J.Str(rel, "published_at")
                        });
                        return true;
                    }
                    catch (Exception ex)
                    {
                        res.SetJson(new JsonObject { ["ok"] = false, ["message"] = "网络异常：" + ex.Message });
                        return true;
                    }
                }

                case "/api/update/download":
                    if (!ValidRepo(repo)) { res.SetJson(new JsonObject { ["ok"] = false, ["message"] = "仓库格式应为 owner/repo" }); return true; }
                    res.SetJson(new JsonObject { ["ok"] = true, ["state"] = StartDownload(repo) });
                    return true;

                case "/api/update/progress":
                    res.SetJson(new JsonObject { ["ok"] = true, ["state"] = GetState() });
                    return true;

                case "/api/update/reset":
                    SetIdle();
                    res.SetJson(new JsonObject { ["ok"] = true });
                    return true;

                case "/api/update/install":
                {
                    var s = GetState();
                    var file = J.Str(s, "file");
                    if (J.Str(s, "status") != "ready" || file.Length == 0 || !File.Exists(file))
                    {
                        res.SetJson(new JsonObject { ["ok"] = false, ["message"] = "安装包尚未就绪" });
                        return true;
                    }
                    // 只把路径交回宿主，ShellExecute 由宿主做（会弹 UAC，属 Windows 安全机制）
                    res.SetJson(new JsonObject { ["ok"] = true, ["file"] = file });
                    return true;
                }
            }
            return false;
        }
    }
}

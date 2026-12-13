using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Text.Json.Nodes;
using System.Threading.Tasks;

namespace OrangeJuiceMusic.Engine
{
    /// <summary>音源适配器：与过渡期 js 引擎的 handle(p, u, send) 语义一致</summary>
    internal interface ICzSource
    {
        /// <summary>返回 true 表示已处理；false 表示不是自己的路由</summary>
        Task<bool> HandleAsync(CzRequest req, string path, CzResponse res);
    }

    /// <summary>
    /// 进程内本地引擎。
    /// 对外 URL 结构与 engine/server.js 完全一致，因此前端 JS 无需改动。
    /// </summary>
    internal sealed class CzEngine : IDisposable
    {
        private readonly CzHttpServer _server;
        private readonly CzMediaProxy _media = new();
        private readonly List<ICzSource> _sources = new();

        public readonly CzTokenStore Tokens = new();

        public int Port => _server.Port;
        public string BaseUrl => "http://127.0.0.1:" + _server.Port + "/";

        private static readonly Dictionary<string, string> Mime = new(StringComparer.OrdinalIgnoreCase)
        {
            [".html"] = "text/html; charset=utf-8",
            [".htm"] = "text/html; charset=utf-8",
            [".js"] = "text/javascript; charset=utf-8",
            [".mjs"] = "text/javascript; charset=utf-8",
            [".css"] = "text/css; charset=utf-8",
            [".json"] = "application/json; charset=utf-8",
            [".map"] = "application/json; charset=utf-8",
            [".png"] = "image/png",
            [".jpg"] = "image/jpeg",
            [".jpeg"] = "image/jpeg",
            [".webp"] = "image/webp",
            [".gif"] = "image/gif",
            [".svg"] = "image/svg+xml",
            [".ico"] = "image/x-icon",
            [".woff"] = "font/woff",
            [".woff2"] = "font/woff2",
            [".ttf"] = "font/ttf",
            [".txt"] = "text/plain; charset=utf-8"
        };

        public CzEngine(int port = 0)
        {
            _server = new CzHttpServer(port, HandleAsync);
        }

        public void Register(ICzSource source) => _sources.Add(source);

        public void Start()
        {
            CzPaths.EnsureDir();
            _server.Start();
        }

        /* ---------------- 分发 ---------------- */

        private async Task HandleAsync(CzRequest req, CzResponse res)
        {
            var p = req.Path;
            try
            {
                if (p.StartsWith("/audio/", StringComparison.Ordinal))
                {
                    await ProxyAudio(req, res, p.Substring(7));
                    return;
                }
                if (p.StartsWith("/video/", StringComparison.Ordinal))
                {
                    await ProxyVideo(req, res, p.Substring(7));
                    return;
                }
                if (p == "/img")
                {
                    await _media.ProxyImageAsync(res, req.Q("url"));
                    return;
                }

                if (p == "/api/version") { ApiVersion(res); return; }
                if (p == "/api/status") { await ApiStatus(res); return; }

                if (p == "/api/log")
                {
                    if (req.Method == "POST") { ApiLogPost(req, res); return; }
                    res.SetJson(new JsonObject { ["ok"] = true, ["text"] = CzLog.ReadTail() });
                    return;
                }

                if (p == "/api/library")
                {
                    if (req.Method == "POST") { ApiLibrarySave(req, res); return; }
                    res.SetJson(ReadLibrary());
                    return;
                }

                // 各音源自行认领
                foreach (var s in _sources)
                {
                    if (await s.HandleAsync(req, p, res)) return;
                }

                if (p.StartsWith("/api/", StringComparison.Ordinal))
                {
                    res.SetJson(new JsonObject { ["code"] = -404, ["message"] = "接口不存在" }, 404);
                    return;
                }

                await ServeStaticAsync(req, res, p);
            }
            catch (Exception ex)
            {
                CzLog.Error("error", "server", p + " → " + ex.Message, ex.ToString());
                if (!res.Started) res.Error(ex.Message);
            }
        }

        private async Task ProxyAudio(CzRequest req, CzResponse res, string id)
        {
            var token = Tokens.GetAudio(Uri.UnescapeDataString(id));
            if (token == null) { res.SetText("音源不存在或已过期", "text/plain; charset=utf-8", 404); return; }
            await _media.ProxyAudioAsync(req, res, token);
        }

        private async Task ProxyVideo(CzRequest req, CzResponse res, string id)
        {
            var token = Tokens.GetVideo(Uri.UnescapeDataString(id));
            if (token == null) { res.SetText("视频不存在或已过期", "text/plain; charset=utf-8", 404); return; }
            await _media.ProxyVideoAsync(req, res, token);
        }

        /* ---------------- 简单接口 ---------------- */

        private static void ApiVersion(CzResponse res)
        {
            // 与 js 版一致：先找 engine/version.txt，再找上一层（应用根目录），
            // 最后找 web 根目录下的 version.txt（安卓端把版本号随前端一起打包，只有这条路可走）
            var engineDir = Path.GetDirectoryName(CzPaths.WebRoot.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar));
            var candidates = new[]
            {
                engineDir == null ? null : Path.Combine(engineDir, "version.txt"),
                engineDir == null ? null : Path.Combine(engineDir, "..", "version.txt"),
                Path.Combine(CzPaths.WebRoot, "version.txt"),
                Path.Combine(AppContext.BaseDirectory, "version.txt")
            };
            var v = "";
            foreach (var f in candidates)
            {
                if (string.IsNullOrEmpty(f)) continue;
                try
                {
                    var t = File.ReadAllText(f).Trim();
                    if (!string.IsNullOrEmpty(t)) { v = t; break; }
                }
                catch { }
            }
            res.SetJson(new JsonObject { ["version"] = string.IsNullOrEmpty(v) ? "0.0.0.0" : v });
        }

        private async Task ApiStatus(CzResponse res)
        {
            // /api/status 是主账号（视频源）的登录态；云端音源有自己的 /api/nc/status
            var logged = false;
            JsonNode profile = null;
            ICzStatusProvider target = null;
            foreach (var s in _sources)
                if (s is ICzStatusProvider sp && sp.StatusKey == "bili") { target = sp; break; }
            if (target == null)
                foreach (var s in _sources)
                    if (s is ICzStatusProvider sp) { target = sp; break; }

            if (target != null)
            {
                logged = target.IsLogged();
                profile = target.Profile();
                // 首次访问时缓存还是空的：补拉一次，否则前端首屏拿不到昵称头像
                if (logged && profile == null)
                {
                    try { profile = await target.ProfileAsync(false); }
                    catch (Exception ex) { CzLog.Error("warn", "status", "拉取账号资料失败：" + ex.Message); }
                }
            }

            res.SetJson(new JsonObject
            {
                ["logged"] = logged,
                ["profile"] = profile
            });
        }

        private static void ApiLogPost(CzRequest req, CzResponse res)
        {
            try
            {
                var o = req.BodyJson();
                CzLog.Error(
                    o?["level"]?.ToString() ?? "error",
                    o?["source"]?.ToString() ?? "frontend",
                    o?["message"]?.ToString() ?? "",
                    o?["detail"]?.ToString());
            }
            catch { }
            res.SetJson(new JsonObject { ["ok"] = true });
        }

        private static JsonNode ReadLibrary()
        {
            try
            {
                var text = File.ReadAllText(CzPaths.LibraryFile);
                var node = Json.Parse(text);
                if (node != null) return node;
            }
            catch { }

            return new JsonObject
            {
                ["favorites"] = new JsonArray(),
                ["history"] = new JsonArray(),
                ["playlists"] = new JsonArray(),
                ["settings"] = new JsonObject { ["theme"] = "dark", ["quality"] = "high" }
            };
        }

        private static void ApiLibrarySave(CzRequest req, CzResponse res)
        {
            try
            {
                var body = req.BodyText;
                // 先校验是合法 JSON 再落盘，避免半截写入把 library.json 弄坏
                var node = Json.Parse(body);
                if (node == null)
                {
                    res.SetJson(new JsonObject { ["ok"] = false, ["message"] = "保存失败" });
                    return;
                }
                CzPaths.EnsureDir();
                var tmp = CzPaths.LibraryFile + ".tmp";
                File.WriteAllText(tmp, node.ToJsonString(), Encoding.UTF8);
                File.Copy(tmp, CzPaths.LibraryFile, true);
                try { File.Delete(tmp); } catch { }
                res.SetJson(new JsonObject { ["ok"] = true });
            }
            catch (Exception ex)
            {
                CzLog.Error("error", "library", "保存失败 " + ex.Message);
                res.SetJson(new JsonObject { ["ok"] = false, ["message"] = "保存失败" });
            }
        }

        /* ---------------- 静态文件 ---------------- */

        private static async Task ServeStaticAsync(CzRequest req, CzResponse res, string pathname)
        {
            var root = Path.GetFullPath(CzPaths.WebRoot);
            var rel = pathname == "/" ? "index.html" : pathname.TrimStart('/');
            rel = rel.Replace('/', Path.DirectorySeparatorChar);

            string full;
            try { full = Path.GetFullPath(Path.Combine(root, rel)); }
            catch { res.NotFound("404"); return; }

            // 目录穿越防护：结果必须仍在 web 根目录内
            if (!full.StartsWith(root, StringComparison.OrdinalIgnoreCase))
            {
                res.SetText("403", "text/plain; charset=utf-8", 403);
                return;
            }

            if (!File.Exists(full))
            {
                res.SetText("404", "text/plain; charset=utf-8", 404);
                return;
            }

            try
            {
                var bytes = await File.ReadAllBytesAsync(full);
                var ext = Path.GetExtension(full).ToLowerInvariant();
                res.SetBytes(bytes, Mime.TryGetValue(ext, out var m) ? m : "application/octet-stream");
                res.SetHeader("Cache-Control", "no-cache");
            }
            catch (Exception ex)
            {
                CzLog.Error("error", "static", pathname + " → " + ex.Message);
                res.NotFound("404");
            }
        }

        public void Dispose()
        {
            // 源可能持有外部资源（后台浏览器、临时文件），退出时一并收掉
            foreach (var s in _sources)
                if (s is IDisposable d) { try { d.Dispose(); } catch { } }
            _server.Dispose();
        }
    }

    /// <summary>向 /api/status 提供登录态的源可实现此接口</summary>
    internal interface ICzStatusProvider
    {
        /// <summary>该源对应的状态键：主账号为 "bili"，云端音源为 "nc"</summary>
        string StatusKey { get; }
        bool IsLogged();
        JsonNode Profile();
        /// <summary>取账号资料；缓存为空时会主动向平台拉一次（首屏需要）</summary>
        Task<JsonNode> ProfileAsync(bool force);
    }
}

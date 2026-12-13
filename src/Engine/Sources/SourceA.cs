using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

namespace OrangeJuiceMusic.Engine
{
    /// <summary>能按歌名搜歌、按 id 取歌词的源，用于跨源歌词兜底匹配</summary>
    internal interface ILyricProvider
    {
        string SourceId { get; }
        Task<List<JsonObject>> SearchForLyricAsync(string query, int limit);
        Task<(string type, JsonArray lines)> LyricByIdAsync(string rawId);
    }
}

namespace OrangeJuiceMusic.Engine.Sources
{
    /// <summary>
    /// 云端音源 A（路由前缀 /api/nc）—— 与旧引擎 netease-core.js 行为一一对应。
    ///
    /// 路由前缀保持 "nc" 不变：前端 4200 行 JS 与歌曲 id 前缀（nc-）都依赖它。
    /// </summary>
    internal sealed class SourceA : ICzSource, ICzStatusProvider, ILyricProvider
    {
        public const string Base = "https://music.163.com";
        public const string Iface = "https://interface.music.163.com";

        private static readonly string[] KeepCookies =
            { "MUSIC_U", "MUSIC_R_T", "MUSIC_A", "__csrf", "NMTID", "_ntes_nuid", "__remember_me", "_iuqxldmzr_" };

        private readonly CloudHttp _http;
        private readonly CzEngine _engine;
        private readonly IBrowserBridge _bridge = BridgeFactory.Create();
        private JsonNode _profile;
        private readonly object _profileLock = new();

        public string SourceId => "nc";

        public string StatusKey => "nc";

        public SourceA(CzEngine engine)
        {
            _engine = engine;
            var file = Path.Combine(CzPaths.DataDir, "cloudA-cookies.json");
            MigrateLegacyCookieFile(file);
            _http = new CloudHttp(file, Base + "/");
        }

        public void Dispose() => _bridge.Dispose();

        /// <summary>兼容升级：旧引擎的登录态直接接管，用户不用重新登录</summary>
        private static void MigrateLegacyCookieFile(string target)
        {
            try
            {
                if (File.Exists(target)) return;
                var legacy = Path.Combine(CzPaths.DataDir, "netease" + "-cookies.json");
                if (!File.Exists(legacy)) return;
                Directory.CreateDirectory(Path.GetDirectoryName(target)!);
                File.Copy(legacy, target, false);
            }
            catch { }
        }

        /* ================= 路由 ================= */

        public async Task<bool> HandleAsync(CzRequest req, string p, CzResponse res)
        {
            // 通用评论入口：按 source 分流
            if (p == "/api/comments")
            {
                var src = (req.Q("source") ?? "bili").ToLowerInvariant();
                if (src != "nc" && src != "netease") return false;
                res.SetJson(await CommentsAsync(req.Q("id"), req.QInt("page", 1)));
                return true;
            }

            if (!p.StartsWith("/api/nc/", StringComparison.Ordinal)) return false;

            switch (p)
            {
                case "/api/nc/status":
                    res.SetJson(new JsonObject
                    {
                        ["logged"] = IsLogged(),
                        ["profile"] = await GetProfileAsync()
                    });
                    return true;

                case "/api/nc/search":
                    res.SetJson(await SearchAsync(req.Q("keyword") ?? "", req.QInt("page", 1)));
                    return true;

                case "/api/nc/search-playlist":
                    res.SetJson(await SearchPlaylistsAsync(req.Q("keyword") ?? "", req.QInt("page", 1)));
                    return true;

                case "/api/nc/suggest":
                    res.SetJson(await SuggestAsync(req.Q("keyword") ?? ""));
                    return true;

                case "/api/nc/recommend":
                    res.SetJson(await RecommendAsync());
                    return true;

                case "/api/nc/playlist":
                    res.SetJson(await PlaylistDetailAsync(req.Q("id")));
                    return true;

                case "/api/nc/toplist":
                    res.SetJson(await ToplistAsync(req.Q("id")));
                    return true;

                case "/api/nc/user-playlists":
                    res.SetJson(await UserPlaylistsAsync());
                    return true;

                case "/api/nc/likelist":
                    res.SetJson(await LikeListAsync());
                    return true;

                case "/api/nc/songurl":
                    res.SetJson(await SongUrlAsync(req.Q("id"), req.Q("level")));
                    return true;

                case "/api/nc/stream":
                    res.SetJson(await StreamAsync(req.Q("id"), req.Q("level")));
                    return true;

                case "/api/nc/lyric":
                    res.SetJson(await LyricAsync(req.Q("id")));
                    return true;

                case "/api/nc/search-artist":
                    res.SetJson(await SearchArtistsAsync(req.Q("keyword") ?? "", req.QInt("page", 1)));
                    return true;

                case "/api/nc/artist-songs":
                    res.SetJson(await ArtistSongsAsync(req.Q("id")));
                    return true;

                case "/api/nc/lyric-match":
                    res.SetJson(await MatchLyricAsync(req.Q("title"), req.Q("author"), req.Q("duration"), req.Q("exclude")));
                    return true;

                case "/api/nc/comments":
                    res.SetJson(await CommentsAsync(req.Q("id"), req.QInt("page", 1)));
                    return true;

                case "/api/nc/import-cookie":
                    res.SetJson(await ImportCookieAsync(req.Q("cookie") ?? ""));
                    return true;

                case "/api/nc/logout":
                    res.SetJson(Logout());
                    return true;

                case "/api/nc/qr/generate":
                    res.SetJson(await QrGenerateAsync());
                    return true;

                case "/api/nc/qr/poll":
                    res.SetJson(await QrPollAsync(req.Q("key")));
                    return true;

                case "/api/nc/browser-login":
                    res.SetJson(await BrowserLoginAsync());
                    return true;

                case "/api/nc/scan-info":
                    res.SetJson(await ScanInfoAsync());
                    return true;
            }

            return false;
        }

        /* ================= 登录态 ================= */

        public bool IsLogged()
        {
            // MUSIC_A 也要认：安卓端用系统 WebView 登录时，网易云有时只下发 MUSIC_A
            // （匿名/弱凭证）。LoginActivity 见到 MUSIC_A 就判定登录成功并关窗，
            // 如果这里不认，就会出现「窗口关了但 App 仍显示未登录」。
            return _http.GetCookie("MUSIC_U") != null
                || _http.GetCookie("MUSIC_A") != null
                || _http.GetCookie("MUSIC_R_T") != null
                || _http.GetCookie("__csrf") != null;
        }

        public JsonNode Profile()
        {
            lock (_profileLock) return _profile?.DeepClone();
        }

        public Task<JsonNode> ProfileAsync(bool force) => GetProfileAsync(force);

        private async Task<JsonNode> GetProfileAsync(bool force = false)
        {
            if (!force)
            {
                lock (_profileLock) if (_profile != null) return _profile.DeepClone();
            }
            if (!IsLogged())
            {
                lock (_profileLock) _profile = null;
                return null;
            }

            var d = await WeapiPostAsync("/weapi/w/nuser/account/get", new JsonObject());
            var acc = d?["account"];
            if (acc != null)
            {
                var p = new JsonObject
                {
                    ["uid"] = J.Num(acc, "id"),
                    ["name"] = J.Str(d, "profile.nickname", "用户"),
                    ["avatar"] = J.Str(d, "profile.avatarUrl"),
                    ["vip"] = J.Num(acc, "vipType") > 0
                };
                lock (_profileLock) _profile = p;
            }
            return Profile();
        }

        private async Task<JsonObject> ImportCookieAsync(string raw)
        {
            if (string.IsNullOrWhiteSpace(raw))
                return new JsonObject { ["ok"] = false, ["logged"] = IsLogged(), ["message"] = "Cookie 为空" };

            foreach (var seg in Regex.Split(raw, @";\s*"))
            {
                int i = seg.IndexOf('=');
                if (i <= 0) continue;
                _http.SetCookie(seg.Substring(0, i), seg.Substring(i + 1));
            }
            _http.Save();
            if (IsLogged()) await GetProfileAsync(true);

            var logged = IsLogged();
            var prof = Profile();
            return new JsonObject
            {
                ["ok"] = logged,
                ["logged"] = logged,
                ["profile"] = prof?.DeepClone(),
                ["message"] = logged
                    ? (prof != null ? "登录成功" : "凭证已保存，但没能验证通过，可能已失效")
                    : "Cookie 里没有找到登录凭证，请把整段 Cookie 都复制过来"
            };
        }

        private JsonObject Logout()
        {
            _http.Clear();
            lock (_profileLock) _profile = null;
            lock (QrLock) _qr = null;

            // 同步清掉后台浏览器里的登录态，否则下次扫码会被旧账号直接顶回来
            try { _bridge.ClearAsync().GetAwaiter().GetResult(); } catch { }

            return new JsonObject { ["ok"] = true };
        }

        /* ================= 扫码登录 ================= */

        private sealed class QrState
        {
            public string Key = "";
            public long At;
            public bool FromBrowser;   // true=key 由后台浏览器签发，轮询优先走浏览器
        }

        private static QrState _qr;
        private static readonly object QrLock = new();

        private async Task<JsonObject> QrGenerateAsync()
        {
            // 先用后台浏览器（真实指纹）去拿 key：直连接口常常直接被账号级风控拦掉
            var key = "";
            var fromBrowser = false;
            try
            {
                var b = await _bridge.UnikeyAsync();
                if (J.At(b, "ok") != null && J.Str(b, "ok") == "true") { key = J.Str(b, "key"); fromBrowser = !string.IsNullOrEmpty(key); }
                if (string.IsNullOrEmpty(key) || key == "{}") { CzLog.Error("warn", "nc-login", "bridge unikey raw=" + (b?.ToJsonString() ?? "null")); key = ""; fromBrowser = false; }
            }
            catch { }

            if (string.IsNullOrEmpty(key))
            {
                var r = await _http.SendAsync(Iface + "/api/login/qrcode/unikey?type=1", absorbCookies: true);
                key = J.Str(r.Json, "unikey");
                if (string.IsNullOrEmpty(key))
                {
                    return new JsonObject
                    {
                        ["code"] = -1,
                        ["png"] = "",
                        ["message"] = J.Str(r.Json, "message", "获取登录 key 失败，请稍后重试")
                    };
                }
            }

            var url = "https://music.163.com/login?codekey=" + key;
            lock (QrLock) _qr = new QrState { Key = key, At = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), FromBrowser = fromBrowser };

            return new JsonObject
            {
                ["key"] = key,
                ["url"] = url,
                ["png"] = QrCode.DataUrl(url, 240)
            };
        }

        private async Task<JsonObject> QrPollAsync(string key)
        {
            QrState st;
            lock (QrLock) st = _qr;

            if (string.IsNullOrEmpty(key) || (st != null && st.Key != key))
                return Msg("expired", "二维码已失效，请刷新");
            if (st == null)
            {
                st = new QrState { Key = key, At = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), FromBrowser = true };
                lock (QrLock) _qr = st;
            }

            // ① 浏览器里可能已经有登录态（上一次开过登录窗口），先收一次
            if (await TakeBrowserCookiesAsync()) return await LoginOk();

            // ② 让隐藏浏览器在它自己的页面上下文里轮询（带完整指纹与站点 cookie）
            //    只有 key 本身就是浏览器签发时才值得先问浏览器；直连签发的 key
            //    在浏览器会话里不存在，问了只会得到 800。
            long? code = null;
            if (st.FromBrowser)
            {
                try
                {
                    var b = await _bridge.PollAsync(key);
                    if (J.At(b, "ok") != null && J.Str(b, "ok") == "true")
                    {
                        code = J.Num(b, "code", -1);
                        ImportCookies(J.At(b, "cookies") as JsonObject);
                    }
                }
                catch { }
            }

            // ③ 接口轮询：浏览器没给出确定码、或给出 800/异常码时，都用直连再核对一次。
            //    key 是哪个通道签发的，就用哪个通道问：直连签发的 key 在浏览器里查不到，
            //    浏览器会直接回 800，不能拿它当"过期"。
            if (code == null || code == -1 || code == 800)
            {
                var r = await _http.SendAsync(
                    Iface + "/api/login/qrcode/client/login?key=" + Uri.EscapeDataString(key) + "&type=1",
                    absorbCookies: true);
                var d = r.Json;
                var direct = J.Num(d, "code", -1);
                _http.AbsorbCookies(r, J.Str(d, "cookie"));
                // 直连拿到明确的"进行中"状态，就采信它，覆盖浏览器的误判
                if (direct == 801 || direct == 802 || direct == 803 || direct == 8821)
                    code = direct;
                else if (code == null || code == -1)
                    code = direct;
            }

            if (IsLogged()) return await LoginOk();

            switch (code)
            {
                case 803:
                    // 成功码但凭证还没落地：稍等再读一次浏览器 cookie
                    await Task.Delay(800);
                    if (await TakeBrowserCookiesAsync()) return await LoginOk();
                    if (IsLogged()) return await LoginOk();
                    return Msg("scanned", "已确认，正在写入登录凭证…");
                case 801:
                    return Msg("waiting", "请用手机 App 扫码");
                case 802:
                    return Msg("scanned", "已扫码，请在手机上确认");
                case 800:
                    lock (QrLock) _qr = null;
                    await CloseBrowserQuietly();
                    return Msg("expired", "二维码已过期，请刷新");
                case 8821:
                    // 账号级风控拦截签发凭证：扫码链路本身是通的，但最后一步被拒
                    lock (QrLock) _qr = null;
                    await CloseBrowserQuietly();
                    return new JsonObject
                    {
                        ["status"] = "risk",
                        ["risk"] = true,
                        ["message"] = "对方风控拦截了扫码登录（8821），请改用「浏览器登录」"
                    };
            }

            if (DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - st.At > 180000)
            {
                lock (QrLock) _qr = null;
                await CloseBrowserQuietly();
                return Msg("expired", "二维码已过期，请刷新");
            }

            return new JsonObject { ["status"] = "unknown", ["message"] = "等待扫码确认…", ["code"] = code ?? -1 };
        }

        private async Task<JsonObject> LoginOk()
        {
            lock (QrLock) _qr = null;
            var p = await GetProfileAsync(true);
            return new JsonObject
            {
                ["status"] = "ok",
                ["message"] = "登录成功",
                ["profile"] = p?.DeepClone() ?? new JsonObject { ["name"] = "用户" }
            };
        }

        /// <summary>可见窗口登录：用户自己在真实浏览器里输账号密码，成功后取凭证</summary>
        private async Task<JsonObject> BrowserLoginAsync()
        {
            JsonObject r;
            try { r = await _bridge.VisibleLoginAsync(); }
            catch (Exception ex) { return new JsonObject { ["ok"] = false, ["message"] = "打开登录窗口失败：" + ex.Message }; }

            if (J.At(r, "ok") != null && J.Str(r, "ok") == "true")
            {
                ImportCookies(J.At(r, "cookies") as JsonObject);
                await GetProfileAsync(true);
                if (IsLogged())
                    return new JsonObject { ["ok"] = true, ["logged"] = true, ["profile"] = Profile()?.DeepClone() };
                return new JsonObject
                {
                    ["ok"] = false,
                    ["message"] = "已读取到 Cookie，但没有登录凭证 MUSIC_U，请确认是否登录成功"
                };
            }
            return new JsonObject
            {
                ["ok"] = false,
                ["cancelled"] = true,
                ["message"] = J.Str(r, "message", "登录窗口已关闭，未获取到登录凭证")
            };
        }

        private async Task<JsonObject> ScanInfoAsync()
        {
            var info = new JsonObject();
            try { info = await _bridge.InfoAsync(); } catch { }
            return new JsonObject
            {
                ["logged"] = IsLogged(),
                ["profile"] = Profile()?.DeepClone(),
                ["alive"] = J.At(info, "alive") != null && J.Str(info, "alive") == "true",
                ["url"] = J.Str(info, "url"),
                ["cookies"] = J.At(info, "cookies")?.DeepClone()
            };
        }

        /// <summary>把浏览器里的 cookie 收进本地罐（只认有登录价值的那些键）</summary>
        private bool ImportCookies(JsonObject map)
        {
            if (map == null) return IsLogged();
            var changed = false;
            foreach (var kv in map)
            {
                var v = kv.Value?.ToString();
                if (string.IsNullOrEmpty(v)) continue;
                if (!KeepCookies.Contains(kv.Key)) continue;
                if (_http.GetCookie(kv.Key) != v) { _http.SetCookie(kv.Key, v); changed = true; }
            }
            if (changed) _http.Save();
            return IsLogged();
        }

        private async Task<bool> TakeBrowserCookiesAsync()
        {
            if (IsLogged()) return true;
            try
            {
                var map = await _bridge.ReadAsync();
                return ImportCookies(map);
            }
            catch { return false; }
        }

        private async Task CloseBrowserQuietly()
        {
            try { await _bridge.CloseAsync(); } catch { }
        }

        private static JsonObject Msg(string status, string message) =>
            new() { ["status"] = status, ["message"] = message };

        /* ================= 搜索 ================= */

        private async Task<JsonNode> WeapiPostAsync(string endpoint, JsonObject data, int retry = 3)
        {
            data ??= new JsonObject();
            var csrf = _http.GetCookie("__csrf") ?? "";
            data["csrf_token"] = csrf;

            JsonNode result = null;
            for (int attempt = 0; attempt <= retry; attempt++)
            {
                // 每次重试都重新生成签名：同一份签名重放更容易被判为空响应
                var body = ParamCrypto.Build(data.ToJsonString());
                var r = await _http.SendAsync(Base + endpoint, "POST", body);
                result = r.Json;

                bool empty = r.Status == 200 && string.IsNullOrEmpty(r.Text);
                var code = J.Num(result, "code", 0);
                if (empty || code == -2)
                {
                    if (attempt < retry) await Task.Delay(300 * (attempt + 1));
                    continue;
                }
                // 405 是频控，退避重试
                if (code == 405 && attempt < retry)
                {
                    await Task.Delay(700);
                    continue;
                }
                break;
            }
            return result;
        }

        private async Task<JsonNode> GetJsonAsync(string url, int retry = 2)
        {
            JsonNode result = null;
            for (int attempt = 0; attempt <= retry; attempt++)
            {
                var r = await _http.SendAsync(url);
                result = r.Json;
                if (r.Status == 200 && !string.IsNullOrEmpty(r.Text) && J.Num(result, "code", 0) != -2)
                    return result;
                if (attempt < retry) await Task.Delay(180 * (attempt + 1));
            }
            return result;
        }

        private static string Strip(string s)
        {
            if (string.IsNullOrEmpty(s)) return "";
            var t = Regex.Replace(s, "<[^>]*>", "");
            return t.Replace("&amp;", "&");
        }

        private static string Sec(double ms)
        {
            var secs = (long)Math.Max(0, Math.Floor(ms / 1000.0));
            return (secs / 60).ToString("00") + ":" + (secs % 60).ToString("00");
        }

        private static string Https(string u) =>
            string.IsNullOrEmpty(u) ? "" : u.StartsWith("http://", StringComparison.Ordinal) ? "https://" + u.Substring(7) : u;

        private static JsonObject MapSong(JsonNode s)
        {
            if (s == null) return null;

            var artistsNode = J.At(s, "artists") ?? J.At(s, "ar");
            var names = new List<string>();
            if (artistsNode is JsonArray arr)
                foreach (var a in arr)
                {
                    var n = J.Str(a, "name");
                    if (!string.IsNullOrEmpty(n)) names.Add(n);
                }

            var albumNode = J.At(s, "album") ?? J.At(s, "al");
            var albumName = Strip(J.Str(albumNode, "name"));
            var pic = Https(J.Str(albumNode, "picUrl"));
            if (string.IsNullOrEmpty(pic)) pic = Https(J.Str(s, "picUrl"));

            double durMs = J.Dbl(s, "duration");
            if (durMs <= 0) durMs = J.Dbl(s, "dt");

            var playCount = J.Num(s, "popularity");
            if (playCount <= 0) playCount = J.Num(s, "pop");

            var o = new JsonObject
            {
                ["id"] = "nc-" + J.Str(s, "id"),
                ["rawId"] = J.Num(s, "id"),
                ["source"] = "netease",
                ["title"] = Strip(J.Str(s, "name")),
                ["author"] = Strip(string.Join(" / ", names)),
                ["album"] = albumName,
                ["pic"] = pic,
                ["duration"] = Sec(durMs),
                ["durationMs"] = (long)durMs,
                ["play"] = playCount,
                ["desc"] = ""
            };
            var fee = J.At(s, "fee");
            if (fee != null) o["fee"] = J.Num(s, "fee");
            return o;
        }

        private async Task<JsonNode> SearchAsync(string keyword, int page)
        {
            page = page < 1 ? 1 : page;
            var offset = (page - 1) * 30;

            // 用云搜索：它是唯一「一次请求就带 al.picUrl」的搜索接口。
            // 老接口 /weapi/search/get 只给 album.picId，封面必须再打一次 song/detail，
            // 而本机网络对 POST 有偶发 200 空响应，那一次失败就表现为「整页搜索结果全没封面」。
            var d = await WeapiPostAsync("/weapi/cloudsearch/pc", new JsonObject
            {
                ["s"] = keyword ?? "",
                ["type"] = 1,
                ["offset"] = offset,
                ["limit"] = 30,
                ["total"] = true
            });

            // 云搜索偶发失败时退回老接口（结果集一致，只是没有封面）
            if (J.At(d, "result") == null)
            {
                d = await WeapiPostAsync("/weapi/search/get", new JsonObject
                {
                    ["s"] = keyword ?? "",
                    ["type"] = 1,
                    ["offset"] = offset,
                    ["limit"] = 30
                });
            }

            var code = J.Num(d, "code", -1);
            if (code != 0 && code != 200)
                return new JsonObject
                {
                    ["code"] = code,
                    ["message"] = J.Str(d, "message", "搜索失败"),
                    ["list"] = new JsonArray()
                };

            var rawSongs = new List<JsonNode>();
            if (J.At(d, "result.songs") is JsonArray songsArr)
                foreach (var s in songsArr) if (s != null) rawSongs.Add(s);

            var songs = rawSongs.Select(MapSong).Where(x => x != null).ToList();

            // 云搜索正常都会带封面；只有退回老接口或个别缺失时才补，别白打一次请求
            var missing = new List<(int index, long id)>();
            for (int i = 0; i < songs.Count && i < rawSongs.Count; i++)
                if (string.IsNullOrEmpty(J.Str(songs[i], "pic")))
                    missing.Add((i, J.Num(rawSongs[i], "id")));

            if (missing.Count > 0)
            {
                var ids = missing.Select(x => x.id).Where(x => x > 0).ToList();
                if (ids.Count > 0)
                {
                    var cJson = "[" + string.Join(",", ids.Select(i => "{\"id\":" + i + "}")) + "]";
                    var idsJson = "[" + string.Join(",", ids) + "]";
                    var det = await WeapiPostAsync("/weapi/v3/song/detail", new JsonObject
                    {
                        ["c"] = cJson,
                        ["ids"] = idsJson
                    });

                    var byId = new Dictionary<long, string>();
                    if (J.At(det, "songs") is JsonArray detSongs)
                        foreach (var ds in detSongs)
                        {
                            var u = Https(J.Str(ds, "al.picUrl"));
                            if (!string.IsNullOrEmpty(u)) byId[J.Num(ds, "id")] = u;
                        }

                    foreach (var (index, id) in missing)
                        if (byId.TryGetValue(id, out var u2)) songs[index]["pic"] = u2;

                    if (byId.Count == 0)
                        CzLog.Error("warn", "nc", "搜索补封面失败", "缺 " + ids.Count + " 首，detail 无封面");
                }
            }

            var list = new JsonArray();
            foreach (var s in songs) list.Add(s);

            var count = J.Num(d, "result.songCount");
            var hasMore = J.At(d, "result.hasMore") != null
                ? J.Str(d, "result.hasMore") == "true"
                : count > offset + songs.Count;

            return new JsonObject
            {
                ["code"] = 0,
                ["list"] = list,
                ["page"] = page,
                ["more"] = hasMore,
                ["count"] = count
            };
        }

        /// <summary>应答是否可用：有 code 且带 result 节点。空响应/限流/报错都算不可用。</summary>
        private static bool Usable(JsonNode d)
        {
            if (d == null) return false;
            var code = J.Num(d, "code", -1);
            if (code != 0 && code != 200) return false;
            return J.At(d, "result") != null;
        }

        private async Task<JsonNode> SearchPlaylistsAsync(string keyword, int page)
        {
            page = page < 1 ? 1 : page;

            // 两个接口都返回 result.playlists，字段一致；所以先试云搜索（一次请求就带封面，
            // 比 /weapi/search/get 稳定），拿到不可用应答再换另一个、并整体重试一轮。
            // 为什么要重试：本机 POST 偶发 200 空响应，单次失败会让歌单搜索返回空白。
            JsonNode d = null;
            for (var round = 0; round < 2; round++)
            {
                d = await WeapiPostAsync("/weapi/cloudsearch/pc", new JsonObject
                {
                    ["s"] = keyword ?? "",
                    ["type"] = 1000,
                    ["offset"] = (page - 1) * 30,
                    ["limit"] = 30,
                    ["total"] = true
                });
                if (Usable(d)) break;

                d = await WeapiPostAsync("/weapi/search/get", new JsonObject
                {
                    ["s"] = keyword ?? "",
                    ["type"] = 1000,
                    ["offset"] = (page - 1) * 30,
                    ["limit"] = 30
                });
                if (Usable(d)) break;
            }

            // 只有"应答可用但确实没结果"才算正常空；应答不可用才算失败
            var code = J.Num(d, "code", -1);
            if (code != 0 && code != 200)
                return new JsonObject
                {
                    ["code"] = code,
                    ["message"] = J.Str(d, "message", "搜索失败"),
                    ["list"] = new JsonArray()
                };

            var list = new JsonArray();
            if (J.At(d, "result.playlists") is JsonArray arr)
                foreach (var p in arr)
                {
                    if (p == null) continue;
                    var cover = Https(J.Str(p, "coverImgUrl"));
                    if (string.IsNullOrEmpty(cover)) cover = Https(J.Str(p, "picUrl"));
                    var desc = Strip(J.Str(p, "description"));
                    if (desc.Length > 120) desc = desc.Substring(0, 120);
                    list.Add(new JsonObject
                    {
                        ["id"] = "ncp-" + J.Str(p, "id"),
                        ["rawId"] = J.Num(p, "id"),
                        ["source"] = "netease",
                        ["name"] = Strip(J.Str(p, "name")),
                        ["cover"] = cover,
                        ["count"] = J.Num(p, "trackCount"),
                        ["playCount"] = J.Num(p, "playCount"),
                        ["creator"] = Strip(J.Str(p, "creator.nickname")),
                        ["desc"] = desc
                    });
                }

            return new JsonObject
            {
                ["code"] = 0,
                ["list"] = list,
                ["page"] = page,
                ["more"] = J.Str(d, "result.hasMore") == "true",
                ["count"] = J.Num(d, "result.playlistCount")
            };
        }

        /// <summary>歌手搜索：云搜索 type=100，结果在 result.artists。
        /// 与歌单搜索同一套重试（本机 POST 偶发 200 空响应，单次失败会整列表空白）。</summary>
        private async Task<JsonNode> SearchArtistsAsync(string keyword, int page)
        {
            page = page < 1 ? 1 : page;

            JsonNode d = null;
            for (var round = 0; round < 2; round++)
            {
                d = await WeapiPostAsync("/weapi/cloudsearch/pc", new JsonObject
                {
                    ["s"] = keyword ?? "",
                    ["type"] = 100,
                    ["offset"] = (page - 1) * 30,
                    ["limit"] = 30,
                    ["total"] = true
                });
                if (Usable(d)) break;

                d = await WeapiPostAsync("/weapi/search/get", new JsonObject
                {
                    ["s"] = keyword ?? "",
                    ["type"] = 100,
                    ["offset"] = (page - 1) * 30,
                    ["limit"] = 30
                });
                if (Usable(d)) break;
            }

            var code = J.Num(d, "code", -1);
            if (code != 0 && code != 200)
                return new JsonObject
                {
                    ["code"] = code,
                    ["message"] = J.Str(d, "message", "搜索失败"),
                    ["list"] = new JsonArray()
                };

            var list = new JsonArray();
            if (J.At(d, "result.artists") is JsonArray arr)
                foreach (var a in arr)
                {
                    if (a == null) continue;
                    var id = J.Num(a, "id");
                    var name = Strip(J.Str(a, "name"));
                    if (id <= 0 || name.Length == 0) continue;

                    var alias = new List<string>();
                    if (J.At(a, "alias") is JsonArray al)
                        foreach (var x in al)
                        {
                            var s = x?.ToString() ?? "";
                            if (s.Length > 0) alias.Add(s);
                        }

                    list.Add(new JsonObject
                    {
                        ["id"] = "ncar-" + id,
                        ["rawId"] = id,
                        ["source"] = "netease",
                        ["name"] = name,
                        ["cover"] = Https(J.Str(a, "picUrl")),
                        ["songCount"] = J.Num(a, "musicSize"),
                        ["albumCount"] = J.Num(a, "albumSize"),
                        ["alias"] = string.Join(" / ", alias)
                    });
                }

            return new JsonObject
            {
                ["code"] = 0,
                ["list"] = list,
                ["page"] = page,
                ["total"] = J.Num(J.At(d, "result"), "artistCount"),
                ["more"] = list.Count >= 30
            };
        }

        /// <summary>歌手热门歌曲：/weapi/v1/artist/{id} 给 artist + hotSongs。
        /// hotSongs 是新版结构（ar/al/dt），MapSong 两种都兼容。</summary>
        private async Task<JsonNode> ArtistSongsAsync(string id)
        {
            var raw = (id ?? "").Trim();
            if (raw.StartsWith("ncar-", StringComparison.Ordinal)) raw = raw.Substring(5);
            if (!long.TryParse(raw, out var aid) || aid <= 0)
                return new JsonObject { ["code"] = -1, ["message"] = "歌手 id 无效", ["list"] = new JsonArray() };

            var d = await WeapiPostAsync("/weapi/v1/artist/" + aid, new JsonObject());

            JsonArray hot = J.At(d, "hotSongs") as JsonArray;
            if (hot == null || hot.Count == 0)
            {
                // 兜底：热门 50 首接口（返回结构略有不同，字段仍在 songs 下）
                var d2 = await WeapiPostAsync("/weapi/artist/top/song", new JsonObject { ["id"] = aid });
                hot = J.At(d2, "songs") as JsonArray;
                if (hot == null || hot.Count == 0)
                {
                    var code = J.Num(d, "code", -1);
                    return new JsonObject
                    {
                        ["code"] = code == 0 ? 0 : code,
                        ["message"] = code == 0 ? "这个歌手暂时没有可播放的歌曲" : J.Str(d, "message", "读取歌手歌曲失败"),
                        ["list"] = new JsonArray()
                    };
                }
            }

            var list = new JsonArray();
            foreach (var s in hot)
            {
                var song = MapSong(s);
                if (song != null) list.Add(song);
            }

            var artist = J.At(d, "artist");
            return new JsonObject
            {
                ["code"] = 0,
                ["list"] = list,
                ["name"] = Strip(J.Str(artist, "name")),
                ["cover"] = Https(J.Str(artist, "picUrl")),
                ["desc"] = Strip(J.Str(artist, "briefDesc")),
                ["count"] = list.Count
            };
        }

        private async Task<JsonNode> SuggestAsync(string keyword)
        {
            var kw = (keyword ?? "").Trim();
            if (kw.Length == 0) return new JsonObject { ["code"] = 0, ["list"] = new JsonArray() };

            var d = await WeapiPostAsync("/weapi/search/suggest/web", new JsonObject
            {
                ["s"] = kw,
                ["limit"] = 8
            });

            var code = J.Num(d, "code", -1);
            if (code != 0 && code != 200)
            {
                var fb = await SearchAsync(kw, 1);
                var outList = new JsonArray();
                if (J.At(fb, "list") is JsonArray fl)
                    foreach (var x in fl.Take(6)) outList.Add(x?.DeepClone());
                return new JsonObject { ["code"] = 0, ["list"] = outList };
            }

            var list = new JsonArray();
            if (J.At(d, "result.songs") is JsonArray arr)
                foreach (var s in arr.Take(6))
                {
                    if (s == null) continue;
                    var names = new List<string>();
                    if (J.At(s, "artists") is JsonArray ars)
                        foreach (var a in ars)
                        {
                            var n = J.Str(a, "name");
                            if (!string.IsNullOrEmpty(n)) names.Add(n);
                        }
                    list.Add(new JsonObject
                    {
                        ["id"] = "nc-" + J.Str(s, "id"),
                        ["rawId"] = J.Num(s, "id"),
                        ["source"] = "netease",
                        ["title"] = Strip(J.Str(s, "name")),
                        ["author"] = Strip(string.Join(" / ", names)),
                        ["album"] = Strip(J.Str(s, "album.name")),
                        ["pic"] = Https(J.Str(s, "album.picUrl")),
                        ["durationMs"] = J.Num(s, "duration"),
                        ["duration"] = Sec(J.Dbl(s, "duration")),
                        ["play"] = 0
                    });
                }

            return new JsonObject { ["code"] = 0, ["list"] = list };
        }

        /* ================= 歌单 ================= */

        private async Task<JsonNode> RecommendAsync()
        {
            var toplistTask = GetJsonAsync(Base + "/api/toplist/detail");
            var personalizedTask = WeapiPostAsync("/weapi/personalized", new JsonObject { ["limit"] = 8 });
            await Task.WhenAll(toplistTask, personalizedTask);

            var toplist = toplistTask.Result;
            var personalized = personalizedTask.Result;

            var hot = new JsonArray();
            long firstHotId = 0;
            var hl = J.At(toplist, "list") as JsonArray;
            if (hl != null)
                foreach (var l in hl.Take(6))
                {
                    if (l == null) continue;
                    if (firstHotId == 0) firstHotId = J.Num(l, "id");
                    hot.Add(new JsonObject
                    {
                        ["id"] = J.Num(l, "id"),
                        ["name"] = J.Str(l, "title"),
                        ["cover"] = J.Str(l, "coverImgUrl"),
                        ["count"] = J.Num(l, "trackCount")
                    });
                }
            var songs = new JsonArray();
            if (firstHotId > 0)
            {
                var top = await ToplistAsync(firstHotId.ToString(CultureInfo.InvariantCulture));
                if (J.At(top, "list") is JsonArray tracks)
                    foreach (var t in tracks.Take(20)) songs.Add(t?.DeepClone());
            }

            var playlists = new JsonArray();
            if (J.At(personalized, "result") is JsonArray pl)
                foreach (var p in pl)
                {
                    if (p == null) continue;
                    playlists.Add(new JsonObject
                    {
                        ["id"] = J.Num(p, "id"),
                        ["name"] = J.Str(p, "name"),
                        ["cover"] = J.Str(p, "picUrl"),
                        ["count"] = J.Num(p, "trackCount")
                    });
                }

            return new JsonObject { ["code"] = 0, ["hot"] = hot, ["songs"] = songs, ["playlists"] = playlists };
        }

        /// <summary>
        /// 歌单详情。
        /// ⚠️ 必须用 v6 接口：老接口对同一歌单返回残缺的 trackCount/trackIds（"只显示 20 首"的根因）。
        /// 拿到 trackIds 后按 200 一批走 song/detail 补齐，再按原始顺序还原。
        /// </summary>
        private async Task<JsonNode> PlaylistDetailAsync(string id)
        {
            if (string.IsNullOrWhiteSpace(id))
                return new JsonObject { ["code"] = -1, ["message"] = "缺少歌单 ID" };

            var raw = await GetJsonAsync(Base + "/api/v6/playlist/detail?id=" + Uri.EscapeDataString(id) + "&n=1000");
            var res = J.At(raw, "playlist");

            if (res == null)
            {
                var old = await GetJsonAsync(Base + "/api/playlist/detail?id=" + Uri.EscapeDataString(id));
                res = J.At(old, "result");
                if (res == null)
                    return new JsonObject { ["code"] = J.Num(raw, "code", -1), ["message"] = "歌单读取失败" };
            }

            var trackIds = new List<long>();
            if (J.At(res, "trackIds") is JsonArray tids)
                foreach (var t in tids)
                {
                    var v = t is JsonObject ? J.Num(t, "id") : J.Num(new JsonObject { ["v"] = t?.DeepClone() }, "v");
                    if (v > 0) trackIds.Add(v);
                }

            var list = new JsonArray();
            if (trackIds.Count > 0 || J.At(res, "tracks") is JsonArray)
            {
                var byId = new Dictionary<long, JsonObject>();

                // 歌单详情自带 tracks（v6 会带前若干首完整 song 对象）：先收进来当兜底，
                // 后面按 id 拉到的详情会覆盖同名的，不会更差。
                if (J.At(res, "tracks") is JsonArray pre)
                    foreach (var sd in pre)
                    {
                        var m = MapSong(sd);
                        if (m != null) byId[J.Num(sd, "id")] = m;
                    }

                // 批量拉歌曲详情。一次塞 200 个 id 会被上游偶发整批吞掉（返回空 songs），
                // 表现就是"歌单 trackCount=200 但一首都没显示"，所以批量降到 100，
                // 并且某一批一首都没回来时对半拆开再试一次（只拆到 25 为止，避免请求爆炸）。
                async Task FetchAsync(List<long> ids)
                {
                    if (ids.Count == 0) return;
                    var before = byId.Count;
                    try
                    {
                        var det = await WeapiPostAsync("/weapi/v3/song/detail", new JsonObject
                        {
                            ["c"] = "[" + string.Join(",", ids.Select(x => "{\"id\":" + x + "}")) + "]",
                            ["ids"] = "[" + string.Join(",", ids) + "]"
                        });
                        if (J.At(det, "songs") is JsonArray songs)
                            foreach (var sd in songs)
                            {
                                var m = MapSong(sd);
                                if (m != null) byId[J.Num(sd, "id")] = m;
                            }
                    }
                    catch { }

                    if (byId.Count == before && ids.Count > 25)
                    {
                        var half = ids.Count / 2;
                        await FetchAsync(ids.GetRange(0, half));
                        await FetchAsync(ids.GetRange(half, ids.Count - half));
                    }
                }

                const int Batch = 100;
                for (int i = 0; i < trackIds.Count; i += Batch)
                    await FetchAsync(trackIds.Skip(i).Take(Batch).ToList());

                // 正常按 trackIds 顺序输出；万一上游没给 trackIds，就按已取到的顺序输出
                foreach (var tid in trackIds.Count > 0 ? trackIds : byId.Keys.ToList())
                    if (byId.TryGetValue(tid, out var m)) list.Add(m);

                // 封面兜底：detail 偶尔缺封面，用歌单里自带的 tracks 补
                var missing = false;
                foreach (var x in list) if (string.IsNullOrEmpty(J.Str(x, "pic"))) { missing = true; break; }
                if (missing)
                {
                    var fallback = new Dictionary<long, string>();
                    if (J.At(res, "tracks") is JsonArray rt)
                        foreach (var t in rt)
                        {
                            var u = Https(J.Str(t, "al.picUrl"));
                            if (!string.IsNullOrEmpty(u)) fallback[J.Num(t, "id")] = u;
                        }
                    foreach (var x in list)
                        if (string.IsNullOrEmpty(J.Str(x, "pic")) && fallback.TryGetValue(J.Num(x, "rawId"), out var u))
                            x["pic"] = u;
                }
            }
            else if (J.At(res, "tracks") is JsonArray tracks)
            {
                foreach (var t in tracks)
                {
                    var m = MapSong(t);
                    if (m != null) list.Add(m);
                }
            }

            return new JsonObject
            {
                ["code"] = 0,
                ["name"] = J.Str(res, "name"),
                ["cover"] = J.Str(res, "coverImgUrl"),
                ["creator"] = J.Str(res, "creator.nickname"),
                ["playCount"] = J.Num(res, "playCount"),
                ["trackCount"] = J.Num(res, "trackCount", list.Count),
                ["description"] = J.Str(res, "description"),
                ["list"] = list
            };
        }

        private async Task<JsonNode> ToplistAsync(string id)
        {
            if (string.IsNullOrWhiteSpace(id)) id = "3778678";
            var d = await GetJsonAsync(Base + "/api/v6/playlist/detail?id=" + Uri.EscapeDataString(id) + "&n=1000");
            var list = new JsonArray();
            var ids = new List<long>();
            if (J.At(d, "playlist.trackIds") is JsonArray tids)
                foreach (var t in tids)
                {
                    var v = t is JsonObject ? J.Num(t, "id") : 0;
                    if (v > 0) ids.Add(v);
                }

            if (ids.Count > 0)
            {
                var det = await WeapiPostAsync("/weapi/v3/song/detail", new JsonObject
                {
                    ["c"] = "[" + string.Join(",", ids.Take(100).Select(x => "{\"id\":" + x + "}")) + "]",
                    ["ids"] = "[" + string.Join(",", ids.Take(100)) + "]"
                });
                if (J.At(det, "songs") is JsonArray songs)
                    foreach (var s in songs)
                    {
                        var m = MapSong(s);
                        if (m != null) list.Add(m);
                    }
            }

            return new JsonObject
            {
                ["code"] = 0,
                ["name"] = J.Str(d, "playlist.name"),
                ["list"] = list,
                ["songs"] = list.DeepClone()
            };
        }

        private async Task<JsonNode> UserPlaylistsAsync()
        {
            if (!IsLogged())
                return new JsonObject { ["code"] = -1, ["message"] = "请先登录", ["list"] = new JsonArray() };

            var prof = await GetProfileAsync();
            var d = await WeapiPostAsync("/weapi/user/playlist", new JsonObject
            {
                ["uid"] = J.Num(prof, "uid"),
                ["limit"] = 100,
                ["offset"] = 0
            });

            var code = J.Num(d, "code", -1);
            if (code != 0 && code != 200)
                return new JsonObject { ["code"] = code, ["message"] = "用户歌单读取失败", ["list"] = new JsonArray() };

            var items = new List<(JsonObject o, bool like)>();
            if (J.At(d, "playlist") is JsonArray arr)
                foreach (var p in arr)
                {
                    if (p == null) continue;
                    var like = J.Num(p, "specialType") == 5;
                    items.Add((new JsonObject
                    {
                        ["id"] = J.Num(p, "id"),
                        ["name"] = J.Str(p, "name"),
                        ["cover"] = J.Str(p, "coverImgUrl"),
                        ["count"] = J.Num(p, "trackCount"),
                        ["like"] = like
                    }, like));
                }

            var list = new JsonArray();
            foreach (var it in items.OrderByDescending(x => x.like ? 1 : 0)) list.Add(it.o);
            return new JsonObject { ["code"] = 0, ["list"] = list };
        }

        private async Task<JsonNode> LikeListAsync()
        {
            if (!IsLogged())
                return new JsonObject { ["code"] = -1, ["message"] = "请先登录", ["list"] = new JsonArray() };

            var prof = await GetProfileAsync();
            var d = await WeapiPostAsync("/weapi/user/playlist", new JsonObject
            {
                ["uid"] = J.Num(prof, "uid"),
                ["limit"] = 100,
                ["offset"] = 0
            });

            long likeId = 0;
            if (J.At(d, "playlist") is JsonArray arr)
                foreach (var p in arr)
                    if (J.Num(p, "specialType") == 5) { likeId = J.Num(p, "id"); break; }

            if (likeId == 0) return new JsonObject { ["code"] = 0, ["ids"] = new JsonArray() };

            var det = await GetJsonAsync(Base + "/api/playlist/detail?id=" + likeId);
            var res = J.At(det, "result");
            var ids = new JsonArray();

            var tids = J.At(res, "trackIds") as JsonArray;
            if (tids != null && tids.Count > 0)
                foreach (var t in tids)
                {
                    var v = t is JsonObject ? J.Num(t, "id") : 0;
                    if (v > 0) ids.Add(v);
                }
            else if (J.At(res, "tracks") is JsonArray tracks)
                foreach (var s in tracks)
                {
                    var v = J.Num(s, "id");
                    if (v > 0) ids.Add(v);
                }

            return new JsonObject { ["code"] = 0, ["ids"] = ids, ["playlistId"] = likeId };
        }

        /* ================= 播放地址 ================= */

        /// <summary>给下载管理用：直接取原始音频地址（不换本地代理 token）</summary>
        internal Task<JsonNode> ResolveAudioAsync(string id, string level) => SongUrlAsync(id, level);

        private async Task<JsonNode> SongUrlAsync(string id, string level)
        {
            var raw = Regex.Replace(id ?? "", "^nc-", "");
            if (string.IsNullOrEmpty(raw)) return new JsonObject { ["code"] = -1, ["message"] = "缺少歌曲 ID" };
            var lv = string.IsNullOrEmpty(level) ? "exhigh" : level;

            var d = await WeapiPostAsync("/weapi/song/enhance/player/url/v1", new JsonObject
            {
                ["ids"] = "[" + raw + "]",
                ["level"] = lv,
                ["encodeType"] = "mp3"
            });
            var item = J.At(d, "data.0");

            if (string.IsNullOrEmpty(J.Str(item, "url")) && lv != "standard")
            {
                d = await WeapiPostAsync("/weapi/song/enhance/player/url/v1", new JsonObject
                {
                    ["ids"] = "[" + raw + "]",
                    ["level"] = "standard",
                    ["encodeType"] = "mp3"
                });
                item = J.At(d, "data.0");
            }

            if (string.IsNullOrEmpty(J.Str(item, "url")))
            {
                var r = await GetJsonAsync(Base + "/api/song/enhance/player/url/v1?id=" + raw
                    + "&ids=%5B" + raw + "%5D&level=standard&encodeType=mp3");
                item = J.At(r, "data.0");
            }

            var url = J.Str(item, "url");
            if (string.IsNullOrEmpty(url))
                return new JsonObject
                {
                    ["code"] = -2,
                    ["message"] = J.Str(item, "message", "没有可用音源（该歌曲可能需要登录/会员或已下架）")
                };

            var quality = J.Str(item, "level", lv) + " · " + Math.Round(J.Dbl(item, "br") / 1000) + " kbps";
            return new JsonObject
            {
                ["code"] = 0,
                ["url"] = url,
                ["quality"] = quality,
                ["size"] = J.Num(item, "size"),
                ["fee"] = J.Num(item, "fee")
            };
        }

        /// <summary>把真实地址换成短期 token，前端只看到 /audio/xxx</summary>
        private async Task<JsonNode> StreamAsync(string id, string level)
        {
            var r = await SongUrlAsync(id, level);
            if (J.Num(r, "code", -1) != 0) return r;

            var url = J.Str(r, "url");
            var token = _engine.Tokens.AddAudio(url, Base + "/", netease: true);
            return new JsonObject
            {
                ["code"] = 0,
                ["src"] = "/audio/" + token,
                ["quality"] = J.Str(r, "quality")
            };
        }

        /* ================= 歌词 ================= */

        private static string LyricCacheFile(string key) =>
            Path.Combine(CzPaths.DataDir, "cache", "lyric", CzPaths.Md5Hex(key) + ".json");

        private async Task<(string type, JsonArray lines)> FetchLyricAsync(string rawId)
        {
            var url = Base + "/api/song/lyric?id=" + Regex.Replace(rawId ?? "", "^nc-", "")
                      + "&lv=1&kv=1&tv=-1&rv=-1&yv=1";

            LyricParsers.Parsed best = null;
            for (int attempt = 0; attempt < 3; attempt++)
            {
                var r = await _http.SendAsync(url);
                var p = LyricParsers.Pick(r.Json ?? new JsonObject());
                if (!p.Empty) return (p.Type, p.Lines);
                best = p;
                if (attempt < 2) await Task.Delay(150 * (attempt + 1));
            }
            return (best?.Type ?? "", best?.Lines ?? new JsonArray());
        }

        public async Task<(string type, JsonArray lines)> LyricByIdAsync(string rawId) =>
            await FetchLyricAsync(rawId);

        private async Task<JsonNode> LyricAsync(string id)
        {
            var rawId = Regex.Replace(id ?? "", "^nc-", "");
            if (string.IsNullOrEmpty(rawId))
                return new JsonObject { ["code"] = -1, ["message"] = "缺少歌曲 ID", ["lines"] = new JsonArray() };

            var cf = LyricCacheFile("nc-" + rawId);
            JsonNode outJson = null;

            try
            {
                var (type, lines) = await FetchLyricAsync(rawId);
                outJson = new JsonObject { ["code"] = 0, ["type"] = type, ["lines"] = lines?.DeepClone() ?? new JsonArray() };

                if (lines != null && lines.Count > 0)
                {
                    try
                    {
                        Directory.CreateDirectory(Path.GetDirectoryName(cf)!);
                        File.WriteAllText(cf, outJson.ToJsonString(), new UTF8Encoding(false));
                    }
                    catch { }
                    return outJson;
                }
            }
            catch (Exception ex)
            {
                outJson = new JsonObject { ["code"] = -1, ["message"] = ex.Message, ["lines"] = new JsonArray() };
            }

            // 接口异常或空结果 → 读缓存兜底，断网时仍能看到上次的歌词
            try
            {
                if (File.Exists(cf))
                {
                    var cached = Json.Parse(File.ReadAllText(cf));
                    if (J.At(cached, "lines") is JsonArray cl && cl.Count > 0)
                    {
                        var o = cached.DeepClone() as JsonObject;
                        if (o != null) o["fromCache"] = true;
                        return o ?? cached;
                    }
                }
            }
            catch { }

            return outJson;
        }

        /* ================= 跨源歌词匹配 ================= */

        private static readonly Regex CoverWords = new(
            @"(翻唱|cover|dj|remix|伴奏|纯音乐|type\s*beat|beat|inst\.?|instrumental|降调|升调|加速|减速|slowed|reverb|夜店|串烧|合集|试听|片段|钢琴版|吉他版|八音盒|口琴|纯享|饭制|ai翻唱)",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        public static string CleanTitle(string title)
        {
            var s = title ?? "";
            var quoted = Regex.Match(s, "[《〈]([^》〉]{1,30})[》〉]");
            s = Regex.Replace(s, "【[^】]*】", " ");
            s = Regex.Replace(s, @"\[[^\]]*\]", " ");
            s = Regex.Replace(s, @"\([^)]*\)", " ");
            s = Regex.Replace(s, "（[^）]*）", " ");
            s = Regex.Replace(s, "[《》〈〉\"'“”‘’`]", " ");
            s = Regex.Replace(s, @"(4K|8K|2160P|1080P|720P|60FPS|修复版|高清|超清|官方|完整版|现场版|Live|MV)", " ",
                RegexOptions.IgnoreCase);

            if (Regex.IsMatch(s, @"\s[-–—]\s"))
            {
                var parts = Regex.Split(s, @"\s[-–—]\s+").Select(x => x.Trim()).Where(x => x.Length > 0).ToList();
                if (parts.Count >= 2) s = parts[^1];
            }

            s = Regex.Replace(s, "[|｜·•]", " ");
            s = Regex.Replace(s, @"\s+", " ").Trim();

            if (quoted.Success && quoted.Groups[1].Value.Trim().Length > 0)
            {
                var q = quoted.Groups[1].Value.Trim();
                return q.Length > 40 ? q.Substring(0, 40) : q;
            }
            return s.Length > 40 ? s.Substring(0, 40) : s;
        }

        private static string NormText(string v)
        {
            var s = v ?? "";
            try { s = s.Normalize(NormalizationForm.FormKC); } catch { }
            s = s.ToLowerInvariant();
            s = Regex.Replace(s, "现场|現場|演唱会|演唱會|live版", " live ");
            s = s.Replace("&", " and ");
            s = Regex.Replace(s, @"\b(feat|ft|featuring)\.?\b", " ");
            s = Regex.Replace(s, "[()\\[\\]{}【】（）《》〈〉\"'“”‘’]", " ");
            s = Regex.Replace(s, @"[^\p{L}\p{N}]+", " ");
            s = Regex.Replace(s, @"\s+", " ").Trim();
            return s;
        }

        private static List<string> SplitArtists(string s)
        {
            return Regex.Split(s ?? "", @"\s*[/,，、&]\s*|\s+(?:feat\.?|ft\.?|x)\s+", RegexOptions.IgnoreCase)
                .Select(NormText).Where(x => x.Length > 0).ToList();
        }

        private static bool DurationCompatible(double expected, double candidate)
        {
            if (expected <= 0 || candidate <= 0) return false;
            var tol = Math.Min(Math.Max(7000, Math.Round(expected * 0.06)), 15000);
            return Math.Abs(expected - candidate) <= tol;
        }

        private sealed class TitleCandidate
        {
            public string Name = "";
            public string Artist = "";
        }

        private static List<TitleCandidate> ParseTitleCandidates(string title, string uploader)
        {
            var raw = title ?? "";
            var list = new List<TitleCandidate>();

            void Push(string name, string artist)
            {
                name = Regex.Replace(name ?? "", "[《》〈〉]", "").Trim();
                if (name.Length == 0 || name.Length > 40) return;
                if (list.Any(o => NormText(o.Name) == NormText(name))) return;
                list.Add(new TitleCandidate { Name = name, Artist = (artist ?? "").Trim() });
            }

            var stripped = Regex.Replace(raw, "【[^】]*】", " ");
            stripped = Regex.Replace(stripped, @"\[[^\]]*\]", " ");
            stripped = Regex.Replace(stripped, @"\([^)]*\)", " ");
            stripped = Regex.Replace(stripped, "（[^）]*）", " ");
            stripped = Regex.Replace(stripped,
                @"(4K|8K|2160P|1080P|720P|60FPS|修复版|高清|超清|完整版|官方|MV|音乐视频|无损|高音质|动态歌词|字幕版|收藏级|画质)",
                " ", RegexOptions.IgnoreCase);
            stripped = stripped.Replace("|", " ").Replace("｜", " ");
            stripped = Regex.Replace(stripped, @"\s+", " ").Trim();

            var quoted = Regex.Match(raw, "[《〈]([^》〉]{1,30})[》〉]");
            if (quoted.Success)
            {
                var artist = stripped.Replace(quoted.Value, " ");
                artist = Regex.Replace(artist, "[-–—·•:：]", " ");
                artist = Regex.Replace(artist, @"\s+", " ").Trim();
                Push(quoted.Groups[1].Value, artist);
            }

            var parts = Regex.Split(stripped, @"\s*[-–—]\s*|\s*[·•]\s*").Select(x => x.Trim())
                .Where(x => x.Length > 0).ToList();

            if (parts.Count >= 2)
            {
                Push(string.Join(" ", parts.Skip(1)), parts[0]);
                Push(parts[0], string.Join(" ", parts.Skip(1)));
            }
            else if (parts.Count == 1)
            {
                Push(parts[0], uploader);
            }

            return list;
        }

        private async Task<JsonNode> MatchLyricAsync(string title, string author, string duration, string exclude)
        {
            var raw = title ?? "";
            if (raw.Trim().Length == 0)
                return new JsonObject { ["code"] = -1, ["lines"] = new JsonArray(), ["type"] = "", ["message"] = "歌名为空" };

            /* 用户点「重新匹配」时会把已经试过的结果传进来，用来跳过旧候选换下一个。
             * 传逗号分隔的 id（如 nc-123,qq-456），与 matchedId 同一套写法。 */
            var skip = new HashSet<string>(StringComparer.Ordinal);
            foreach (var one in (exclude ?? "").Split(','))
            {
                var k = one.Trim();
                if (k.Length > 0) skip.Add(k);
            }

            double dur = double.TryParse(duration, NumberStyles.Any, CultureInfo.InvariantCulture, out var dv) ? dv : 0;
            var uploader = Regex.Replace(author ?? "", @"\s*[（(].*?[)）]", "").Trim();
            var uploaderUsable = uploader.Length > 0 && !CoverWords.IsMatch(uploader)
                                 && !Regex.IsMatch(uploader, @"[_|]|官方|频道|搬运|音乐无限|合集|歌单|\d{4}");
            var targets = ParseTitleCandidates(raw, uploaderUsable ? uploader : "");
            if (targets.Count == 0)
                return new JsonObject { ["code"] = 0, ["lines"] = new JsonArray(), ["type"] = "", ["message"] = "歌名解析失败" };

            var nRaw = NormText(raw);

            // 源顺序：有正版曲库的一方优先（翻唱/无版权曲目常只有那边有词），再回自己
            var providers = LyricProviders.All
                .OrderBy(p => p.SourceId == "nc" ? 1 : 0)
                .ToList();

            string fallbackMsg = "";
            /* 一行歌词的候选（纯音乐提示之类）先兜着，实在没有像样的再用 */
            JsonObject poor = null;

            foreach (var prov in providers)
            {
                var cands = new List<JsonObject>();
                var seen = new HashSet<string>();

                foreach (var tg in targets.Take(2))
                {
                    var q = string.IsNullOrEmpty(tg.Artist) ? tg.Name : tg.Name + " " + tg.Artist;
                    List<JsonObject> got = null;
                    try { got = await prov.SearchForLyricAsync(q, 12); } catch { }
                    if ((got == null || got.Count == 0) && !string.IsNullOrEmpty(tg.Artist))
                    {
                        try { got = await prov.SearchForLyricAsync(tg.Name, 12); } catch { }
                    }
                    foreach (var c in got ?? new List<JsonObject>())
                    {
                        var key = J.Str(c, "id");
                        if (!seen.Add(key)) continue;
                        cands.Add(c);
                    }
                    if (cands.Count >= 20) break;
                }

                var scored = new List<(JsonObject c, int sc, double delta)>();
                foreach (var c in cands)
                {
                    var one = ScoreOne(c, targets, nRaw, dur);
                    if (one != null) scored.Add(one.Value);
                }
                scored.Sort((x, y) =>
                {
                    int d = y.sc.CompareTo(x.sc);
                    return d != 0 ? d : x.delta.CompareTo(y.delta);
                });

                foreach (var s in scored.Take(4))
                {
                    if (skip.Count > 0 && skip.Contains(J.Str(s.c, "id"))) continue;
                    (string type, JsonArray lines) p;
                    try { p = await prov.LyricByIdAsync(J.Str(s.c, "rawId")); }
                    catch { continue; }
                    if (p.lines == null || p.lines.Count == 0) continue;

                    var t = J.Str(s.c, "title");
                    var a = J.Str(s.c, "author");
                    var hit = new JsonObject
                    {
                        ["code"] = 0,
                        ["type"] = p.type,
                        ["lines"] = p.lines.DeepClone(),
                        ["source"] = prov.SourceId,
                        ["matched"] = t + (a.Length > 0 ? " - " + a : ""),
                        ["matchedId"] = J.Str(s.c, "id"),
                        ["score"] = s.sc,
                        ["durationDelta"] = s.delta < 9e9 ? s.delta : null
                    };
                    /* 有的候选只有一行（「纯音乐，请欣赏」之类），拿它当结果等于没歌词。
                     * 先记下来，等所有候选都试完了还没有像样的再退回它。 */
                    if (p.lines.Count < 3) { if (poor == null) poor = hit; continue; }
                    return hit;
                }

                if (scored.Count > 0)
                {
                    var top = scored[0].c;
                    var a = J.Str(top, "author");
                    fallbackMsg = "已找到「" + J.Str(top, "title") + (a.Length > 0 ? " - " + a : "") + "」，但该平台未提供歌词";
                }
            }

            return poor ?? new JsonObject
            {
                ["code"] = 0,
                ["lines"] = new JsonArray(),
                ["type"] = "",
                ["message"] = skip.Count > 0
                    ? "已经试过 " + skip.Count + " 个匹配结果，没有更多可换的了"
                    : (fallbackMsg.Length > 0 ? fallbackMsg : "没有歌手/时长都对得上的版本，已跳过以免显示错歌词")
            };
        }

        /// <summary>三重闸门打分：歌名相似 + 歌手命中 + 时长兼容，对不上直接排除（区分原版与翻唱的关键）</summary>
        private static (JsonObject c, int sc, double delta)? ScoreOne(
            JsonObject c, List<TitleCandidate> targets, string nRaw, double dur)
        {
            var t = J.Str(c, "title");
            var a = J.Str(c, "author");
            if (t.Length == 0) return null;
            if (CoverWords.IsMatch(t) || CoverWords.IsMatch(a)) return null;

            var nt = NormText(t);
            var arts = SplitArtists(a);
            var cd = J.Dbl(c, "durationMs");
            var durOk = dur > 0 && cd > 0 && DurationCompatible(dur, cd);

            (JsonObject c, int sc, double delta)? best = null;

            foreach (var tg in targets)
            {
                var nName = NormText(tg.Name);
                if (nName.Length == 0) continue;

                int nameScore = 0;
                if (nt == nName) nameScore = 100;
                else if (nRaw == nt || nRaw.EndsWith(nt, StringComparison.Ordinal)) nameScore = 85;
                else if (nt.Length >= 2 && nRaw.Contains(nt, StringComparison.Ordinal)) nameScore = 75;
                else if (nt.Contains(nName, StringComparison.Ordinal) || nName.Contains(nt, StringComparison.Ordinal)) nameScore = 60;
                if (nameScore == 0) continue;

                var tgArts = SplitArtists(tg.Artist);
                int artistScore = 0;
                if (tgArts.Count > 0)
                {
                    if (arts.Any(x => tgArts.Contains(x))) artistScore = 40;
                    else if (arts.Any(x => x.Length >= 2 && tgArts.Any(y => y.Length >= 2 &&
                                 (x.Contains(y, StringComparison.Ordinal) || y.Contains(x, StringComparison.Ordinal)))))
                        artistScore = 25;
                    if (artistScore == 0) continue;   // 歌手对不上＝翻唱/他人版本，排除
                }
                else if (nameScore < 85) continue;

                if (dur > 0 && cd > 0)
                {
                    if (!durOk) continue;
                }
                else if (nameScore < 85) continue;    // 没时长信息只认强匹配

                int sc = nameScore + artistScore + (durOk ? 10 : 0);
                var play = J.Num(c, "play");
                if (play > 0) sc += (int)Math.Min(4, Math.Log10(play + 1));

                var delta = (dur > 0 && cd > 0) ? Math.Abs(dur - cd) : 9e9;
                if (best == null || sc > best.Value.sc) best = (c, sc, delta);
            }

            return best;
        }

        /* ================= 评论 ================= */

        private static string FmtDate(double sec)
        {
            if (sec <= 0) return "";
            var d = sec > 1e12
                ? DateTimeOffset.FromUnixTimeMilliseconds((long)sec).LocalDateTime
                : DateTimeOffset.FromUnixTimeSeconds((long)sec).LocalDateTime;
            return d.ToString("yyyy-MM-dd");
        }

        private async Task<JsonNode> CommentsAsync(string id, int page)
        {
            var raw = Regex.Replace(id ?? "", "^nc-", "");
            if (string.IsNullOrEmpty(raw))
                return new JsonObject { ["code"] = -1, ["message"] = "缺少歌曲 ID", ["list"] = new JsonArray() };

            page = page < 1 ? 1 : page;
            const int limit = 30;
            var offset = (page - 1) * limit;

            var d = await WeapiPostAsync("/weapi/v1/resource/comments/R_SO_4_" + raw, new JsonObject
            {
                ["rid"] = raw,
                ["offset"] = offset,
                ["limit"] = limit,
                ["total"] = true
            });

            var code = J.Num(d, "code", -1);
            if (code != 200 && code != 0)
                return new JsonObject
                {
                    ["code"] = code,
                    ["message"] = J.Str(d, "message", "评论读取失败（可能需要登录）"),
                    ["list"] = new JsonArray()
                };

            JsonObject MapOne(JsonNode c)
            {
                var replies = new JsonArray();
                if (J.At(c, "beReplied") is JsonArray br)
                    foreach (var x in br.Where(x => !string.IsNullOrEmpty(J.Str(x, "content"))).Take(3))
                        replies.Add(new JsonObject
                        {
                            ["user"] = J.Str(x, "user.nickname"),
                            ["text"] = J.Str(x, "content")
                        });

                var time = J.Dbl(c, "time");
                return new JsonObject
                {
                    ["id"] = J.Num(c, "commentId"),
                    ["user"] = J.Str(c, "user.nickname", J.Str(c, "user.userId", "用户")),
                    ["avatar"] = Https(J.Str(c, "user.avatarUrl")),
                    ["text"] = J.Str(c, "content"),
                    ["like"] = J.Num(c, "likedCount"),
                    ["time"] = time > 0 ? FmtDate(time) : J.Str(c, "timeStr"),
                    ["replies"] = replies
                };
            }

            var list = new JsonArray();
            var seen = new HashSet<long>();

            if (page == 1 && J.At(d, "hotComments") is JsonArray hot)
                foreach (var c in hot)
                {
                    var o = MapOne(c);
                    o["hot"] = 1;
                    seen.Add(J.Num(c, "commentId"));
                    list.Add(o);
                }

            if (J.At(d, "comments") is JsonArray cs)
                foreach (var c in cs)
                {
                    var cid = J.Num(c, "commentId");
                    if (seen.Contains(cid)) continue;
                    seen.Add(cid);
                    list.Add(MapOne(c));
                }

            return new JsonObject
            {
                ["code"] = 0,
                ["list"] = list,
                ["total"] = J.Num(d, "total"),
                ["page"] = page,
                ["more"] = J.Str(d, "more") == "true"
            };
        }

        /* ================= 跨源搜索适配 ================= */

        public async Task<List<JsonObject>> SearchForLyricAsync(string query, int limit)
        {
            var node = await SearchAsync(query, 1);
            var list = new List<JsonObject>();
            if (J.At(node, "list") is JsonArray arr)
                foreach (var s in arr.Take(limit))
                    if (s is JsonObject o) list.Add(o);
            return list;
        }
    }

    /// <summary>歌词兜底匹配时可用源的有序列表</summary>
    internal static class LyricProviders
    {
        private static readonly List<ILyricProvider> Items = new();

        public static void Register(ILyricProvider p)
        {
            if (p == null) return;
            if (!Items.Any(x => x.SourceId == p.SourceId)) Items.Add(p);
        }

        public static IReadOnlyList<ILyricProvider> All => Items;
    }
}

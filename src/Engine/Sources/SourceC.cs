using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

namespace OrangeJuiceMusic.Engine.Sources
{
    /// <summary>
    /// QQ 音乐源 —— 与旧引擎 qq-core.js 行为一一对应。
    ///
    /// 两条价值：① 歌词兜底（另一源对部分曲目不提供歌词，这边有正版曲库）；
    /// ② 扫码登录后读「我的歌单」并按 vkey 取播放地址。
    ///
    /// 登录是最容易踩坑的一段，顺序不能改：
    ///   ptlogin2 扫码 → 只拿到 QQ 网页 cookie（uin/skey/p_skey）
    ///   → oauth2.0/authorize（POST，g_tk 由 skey 算）换 authorization code
    ///   → musicu QQConnectLogin.LoginServer/QQLogin 用 code 换 musickey
    /// 少了第二步会一直 code 80030（未登录）。
    /// </summary>
    internal sealed class SourceC : ICzSource, ICzStatusProvider, ILyricProvider
    {
        private const string AppId = "716027609";
        private const string Daid = "383";
        private const string ThirdAid = "100497308";
        private const string U1 = "https://graph.qq.com/oauth2.0/login_jump";
        private const string OAuth = "https://graph.qq.com/oauth2.0/authorize";
        private const string OAuthRedirect = "https://y.qq.com/portal/wx_redirect.html?login_type=1&surl=https://y.qq.com/";
        private const string ClientId = "100497308";
        private const string PtLoginReferer = "https://xui.ptlogin2.qq.com/";

        private static readonly string[] Musicu =
        {
            "https://u.y.qq.com/cgi-bin/musicu.fcg",
            "https://szu.y.qq.com/cgi-bin/musicu.fcg",
            "https://shu.y.qq.com/cgi-bin/musicu.fcg"
        };

        private static readonly string[] MusicKeys =
            { "musickey", "qqmusic_key", "qm_keyst", "psrf_qqmusic_key" };

        private static readonly Regex PtuiCb = new(@"ptuiCB\('(\d+)','\d+','([^']*)','[^']*','([^']*)'", RegexOptions.Compiled);
        private static readonly Regex HtmlTag = new("<[^>]*>", RegexOptions.Compiled);

        private readonly QqHttp _http;
        private readonly CzEngine _engine;
        private JsonObject _profile;
        private readonly object _lock = new();

        public string SourceId => "qq";

        public string StatusKey => "qq";

        public SourceC(CzEngine engine)
        {
            _engine = engine;
            // 沿用旧文件名，升级后登录态不用重来
            _http = new QqHttp(Path.Combine(CzPaths.DataDir, "qq-cookies.json"));
        }

        /* ================= 登录态 ================= */

        /// <summary>
        /// 只有「音乐凭证」才算登录：p_skey/skey 这类 QQ 网页 cookie 不是音乐登录态，
        /// 用它们调歌单接口只会拿到 code 80030，界面上却显示已登录，反而更误导。
        /// </summary>
        public bool IsLogged()
        {
            foreach (var k in MusicKeys)
                if (!string.IsNullOrEmpty(_http.Get(k))) return true;
            return false;
        }

        private string MusicKey() => _http.First(MusicKeys);

        public JsonNode Profile()
        {
            lock (_lock) return _profile?.DeepClone();
        }

        public Task<JsonNode> ProfileAsync(bool force) => GetProfileAsync(force);

        private static string UinFrom(string s)
        {
            var t = Regex.Replace(s ?? "", @"^o0*", "");
            var digits = new string(t.Where(char.IsDigit).ToArray());
            return digits;
        }

        private string MyUin()
        {
            var m = _http.MetaUin;
            if (!string.IsNullOrEmpty(m)) return m;
            var a = UinFrom(_http.Get("uin"));
            if (a.Length > 0) return a;
            return UinFrom(_http.Get("p_uin"));
        }

        private void NormalizeJar()
        {
            if (string.IsNullOrEmpty(_http.Get("uin")))
                _http.Set("uin", _http.First("ptui_loginuin", "luin", "pt2gguin", "superuin", "p_uin", "musicid", "userid", "wxuin"));

            var key = MusicKey();
            if (key.Length > 0)
            {
                _http.Set("qqmusic_key", key);
                _http.Set("qm_keyst", key);
            }
            if (string.IsNullOrEmpty(_http.Get("musicid")) && !string.IsNullOrEmpty(_http.Get("uin")))
                _http.Set("musicid", _http.Get("uin"));
        }

        /* ================= 签名工具 ================= */

        /// <summary>ptqrtoken = hash33(qrsig)，QQ 前端同一套算法</summary>
        internal static long Hash33(string s)
        {
            long h = 0;
            foreach (var c in s ?? "")
                h = (h * 33 + c) & 0x7fffffff;
            return h;
        }

        /// <summary>g_tk：seed 5381，h += (h&lt;&lt;5) + charCode（32 位截断后取正）</summary>
        internal static long GtkOf(string key)
        {
            if (string.IsNullOrEmpty(key)) return 5381;
            unchecked
            {
                int h = 5381;
                foreach (var c in key) h += (h << 5) + c;
                return (uint)h & 0x7fffffff;
            }
        }

        /* ================= 扫码登录 ================= */

        private async Task<JsonNode> QrGenerateAsync()
        {
            var url = "https://ssl.ptlogin2.qq.com/ptqrshow?appid=" + AppId
                      + "&e=2&l=M&s=3&d=72&v=4&t=" + DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
                      + "&daid=" + Daid + "&pt_3rd_aid=" + ThirdAid
                      + "&u1=" + Uri.EscapeDataString(U1);

            var r = await _http.SendAsync(url, "GET", null, null, PtLoginReferer, absorb: true, wantBytes: true);
            var sig = _http.Get("qrsig") ?? "";
            if (r.Bytes == null || r.Bytes.Length == 0 || sig.Length == 0)
                return new JsonObject { ["code"] = -1, ["message"] = "二维码获取失败，请检查网络" };

            return new JsonObject
            {
                ["code"] = 0,
                ["key"] = sig,
                ["png"] = "data:image/png;base64," + Convert.ToBase64String(r.Bytes)
            };
        }

        /// <summary>① 跟随 check_sig 的跳转链，逐跳收 Set-Cookie（最多 8 跳）</summary>
        private async Task FollowForCookiesAsync(string startUrl)
        {
            var url = startUrl;
            var referer = PtLoginReferer;

            for (int i = 0; i < 8 && !string.IsNullOrEmpty(url); i++)
            {
                var r = await _http.SendAsync(url, "GET", null, null, referer, absorb: true, soft: true);
                if (r.Status < 300 || r.Status >= 400 || string.IsNullOrEmpty(r.Location)) break;

                url = Regex.IsMatch(r.Location, "^https?:", RegexOptions.IgnoreCase)
                    ? r.Location
                    : new Uri(new Uri(url), r.Location).ToString();
                referer = url;
            }
        }

        /// <summary>②③ OAuth 换 code → QQLogin 换 musickey</summary>
        private async Task<bool> ExchangeMusickeyAsync()
        {
            var skey = _http.First("p_skey", "skey", "p_lskey", "lskey");

            // 注意：switch 是空值也要带上（上游按固定参数集校验）
            var form = new List<(string k, string v)>
            {
                ("response_type", "code"),
                ("client_id", ClientId),
                ("redirect_uri", OAuthRedirect),
                ("scope", "all"),
                ("state", "state"),
                ("switch", ""),
                ("from_ptlogin", "1"),
                ("src", "1"),
                ("update_auth", "1"),
                ("openapi", "80901010_1030"),
                ("g_tk", GtkOf(skey).ToString(CultureInfo.InvariantCulture)),
                ("auth_time", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds().ToString(CultureInfo.InvariantCulture)),
                ("ui", "DFEC5395-9E69-4D3E-96A6-300BB770874D")
            };
            var body = string.Join("&", form.Select(x =>
                Uri.EscapeDataString(x.k) + "=" + Uri.EscapeDataString(x.v)));

            var r = await _http.SendAsync(OAuth, "POST", body, "application/x-www-form-urlencoded",
                PtLoginReferer, absorb: true, soft: true);
            var loc = r.Location ?? "";

            var code = Regex.Match(loc, @"[?&]code=([^&]+)").Groups[1].Value;
            if (code.Length == 0) code = Regex.Match(loc, @"code%3D([^&%]+)").Groups[1].Value;
            if (code.Length == 0) return false;

            var payload = new JsonObject
            {
                ["comm"] = new JsonObject { ["g_tk"] = 5381, ["platform"] = "yqq", ["ct"] = 24, ["cv"] = 0 },
                ["req"] = new JsonObject
                {
                    ["module"] = "QQConnectLogin.LoginServer",
                    ["method"] = "QQLogin",
                    ["param"] = new JsonObject { ["code"] = code }
                }
            }.ToJsonString();

            var headers = new Dictionary<string, string>
            {
                ["Origin"] = "https://y.qq.com",
                ["Accept"] = "*/*"
            };

            foreach (var api in Musicu)
            {
                // 这里上游要的是 form-urlencoded，body 却是 JSON —— 历史写法，照抄才通
                var r2 = await _http.SendAsync(api, "POST", payload,
                    "application/x-www-form-urlencoded", OAuthRedirect, absorb: true, soft: true, extraHeaders: headers);
                if (r2.Status != 200 || string.IsNullOrEmpty(r2.Text)) continue;

                var j = r2.Json;
                if (J.Num(j, "code", -1) != 0) continue;
                if (J.At(j, "req.code") != null && J.Num(j, "req.code", 0) != 0) continue;

                // uin/musicid 可能超出 JS 的 2^53，C# 这边 long 够用，但仍按原文正则取，避开字段名变体
                var mid = Regex.Match(r2.Text, "\"(?:musicid|musicId|music_id|userid)\"\\s*:\\s*\"(\\d{5,20})\"").Groups[1].Value;

                var key = Regex.Match(r2.Text, "\"musickey\"\\s*:\\s*\"([^\"]+)\"").Groups[1].Value;
                if (key.Length == 0) key = J.Str(r2.Json, "req.data.musickey");
                if (key.Length == 0) key = J.Str(r2.Json, "req.data.music_key");
                if (key.Length == 0) key = J.Str(r2.Json, "req.data.qqmusic_key");

                var rk = Regex.Match(r2.Text, "\"refresh_key\"\\s*:\\s*\"([^\"]+)\"").Groups[1].Value;
                var rt = Regex.Match(r2.Text, "\"refresh_token\"\\s*:\\s*\"([^\"]+)\"").Groups[1].Value;

                if (mid.Length > 0)
                {
                    _http.Set("musicid", mid);
                    if (string.IsNullOrEmpty(_http.Get("uin"))) _http.Set("uin", mid);
                }
                if (key.Length > 0)
                {
                    _http.Set("musickey", key);
                    _http.Set("qqmusic_key", key);
                    _http.Set("qm_keyst", key);
                }
                if (rk.Length > 0) _http.Set("refresh_key", rk);
                if (rt.Length > 0) _http.Set("refresh_token", rt);
                _http.Save();

                if (key.Length > 0) return true;
            }
            return false;
        }

        private async Task<bool> ResolveLoginAsync(string sigUrl)
        {
            await FollowForCookiesAsync(sigUrl);
            NormalizeJar();

            if (!IsLogged()) await ExchangeMusickeyAsync();

            // 收尾：访问一次个人页，部分账号的音乐 cookie 在这一跳才落地
            await _http.SendAsync("https://y.qq.com/portal/profile.html", "GET", null, null,
                "https://y.qq.com/", absorb: true, soft: true);

            NormalizeJar();
            _http.Save();
            return IsLogged();
        }

        private async Task<JsonNode> QrPollAsync(string key)
        {
            var sig = string.IsNullOrEmpty(key) ? (_http.Get("qrsig") ?? "") : key;
            if (sig.Length == 0)
                return new JsonObject { ["status"] = "expired", ["message"] = "二维码已失效，请刷新" };

            var url = "https://ssl.ptlogin2.qq.com/ptqrlogin?u1=" + Uri.EscapeDataString(U1)
                      + "&ptqrtoken=" + Hash33(sig).ToString(CultureInfo.InvariantCulture)
                      + "&ptredirect=0&h=1&t=1&g=1&from_ui=1&ptlang=2052&action=0-0-"
                      + DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
                      + "&js_ver=20102616&js_type=1&login_sig=&pt_uistyle=40&aid=" + AppId + "&daid=" + Daid
                      + "&pt_3rd_aid=" + ThirdAid + "&has_onekey=1&pttype=1&service=ptqrlogin&nodirect=0";

            var r = await _http.SendAsync(url, "GET", null, null, PtLoginReferer,
                absorb: true, soft: true,
                extraHeaders: new Dictionary<string, string> { ["Cookie"] = "qrsig=" + sig });

            var text = r.Text ?? "";
            var m = PtuiCb.Match(text);
            if (!m.Success) return new JsonObject { ["status"] = "wait", ["message"] = "等待扫码" };

            var code = m.Groups[1].Value;
            var target = m.Groups[2].Value;
            var msg = m.Groups[3].Value;

            if (code == "66") return new JsonObject { ["status"] = "wait", ["message"] = "请用手机 QQ 扫描二维码" };
            if (code == "67") return new JsonObject { ["status"] = "scan", ["message"] = "已扫码，请在手机上点「确认登录」" };
            if (code == "65") return new JsonObject { ["status"] = "expired", ["message"] = "二维码已过期，请刷新" };
            if (code != "0")
                return new JsonObject
                {
                    ["status"] = "error",
                    ["message"] = msg.Length > 0 ? msg : ("登录失败（" + code + "）")
                };

            var uin = UinFrom(Regex.Match(target, @"[?&]uin=([^&]+)").Groups[1].Value);
            if (uin.Length > 0) _http.MetaUin = uin;

            var ok = await ResolveLoginAsync(target);
            if (!ok)
            {
                var hasQq = !string.IsNullOrEmpty(_http.Get("skey")) || !string.IsNullOrEmpty(_http.Get("p_skey"))
                            || !string.IsNullOrEmpty(_http.Get("uin"));
                return new JsonObject
                {
                    ["status"] = "error",
                    ["message"] = hasQq
                        ? "QQ 已确认登录，但换成音乐凭证时被拒绝，请重试一次"
                        : "已确认登录，但没收到 QQ 的登录 Cookie（可能被网络或安全软件拦了），请重试一次"
                };
            }

            _http.MetaUin = MyUin();
            _http.Save();
            lock (_lock) _profile = null;

            var prof = await GetProfileAsync(true);
            return new JsonObject
            {
                ["status"] = "ok",
                ["message"] = "登录成功",
                ["profile"] = prof?.DeepClone()
            };
        }

        private JsonNode Logout()
        {
            _http.ClearAll();
            lock (_lock) _profile = null;
            return new JsonObject { ["code"] = 0, ["logged"] = false };
        }

        /// <summary>
        /// 登录态探针：未登录/假凭证时上游明确回 500003 或 subcode 860100001，真登录回 code 0 + 资料。
        /// 用它判定「这段凭证认不认」，比读歌单靠谱（GetPlaylistByUin 对匿名请求也返回公开歌单）。
        /// </summary>
        private async Task<(string state, JsonNode data, long code)> ProbeAuthedAsync()
        {
            var comm = AuthedComm();
            var body = new JsonObject
            {
                ["comm"] = comm,
                ["req_0"] = new JsonObject
                {
                    ["module"] = "music.UserInfo.userInfo",
                    ["method"] = "GetLoginUserInfo",
                    ["param"] = new JsonObject()
                }
            }.ToJsonString();

            var r = await _http.SendAsync(Musicu[0], "POST", body);
            var res = J.At(r.Json, "req_0");
            if (res == null) return ("unknown", null, 0);

            var code = J.Num(res, "code", 0);
            var sub = J.Num(res, "subcode", 0);
            if (code == 0 && J.At(res, "data") != null) return ("ok", J.At(res, "data"), code);
            if (code == 500003 || sub == 860100001) return ("anonymous", null, code);
            return ("unknown", null, code);
        }

        private async Task<JsonNode> ImportCookieAsync(string raw)
        {
            var backup = _http.Snapshot();

            var txt = Regex.Replace(raw ?? "", @"^\s*Cookie\s*:\s*", "", RegexOptions.IgnoreCase).Trim();
            if (txt.Length == 0) return Fail("请先粘贴 Cookie");

            var n = 0;
            foreach (var seg in Regex.Split(txt, @"[;\r\n]+"))
            {
                var s = seg.Trim();
                if (s.Length == 0) continue;
                int i = s.IndexOf('=');
                if (i <= 0) continue;
                var k = s.Substring(0, i).Trim();
                var v = s.Substring(i + 1).Trim();
                if (k.Length == 0 || k.Any(char.IsWhiteSpace)) continue;
                _http.Set(k, v.Trim('"'));
                n++;
            }

            NormalizeJar();

            JsonNode Fail(string msg)
            {
                _http.Replace(backup);
                _http.Save();
                return new JsonObject { ["ok"] = false, ["message"] = msg };
            }

            if (n == 0) return Fail("没解析出任何 Cookie，请确认复制的是 `k=v; k=v` 形式");
            if (!IsLogged()) return Fail("这段 Cookie 里没有音乐凭证（需要 qm_keyst= 或 qqmusic_key= / musickey=）");
            if (MyUin().Length == 0) return Fail("这段 Cookie 里没有 uin，请把整段都复制过来（含 uin= 或 qqmusic_uin=）");

            var probe = await ProbeAuthedAsync();
            if (probe.state == "anonymous")
                return Fail("平台不认这段凭证（回 500003，说明没登录或已过期），请重新从浏览器复制整段 Cookie");

            _http.Save();
            lock (_lock) _profile = null;

            var prof = await GetProfileAsync(true);
            if (probe.state == "ok" && probe.data != null)
            {
                var nick = J.Str(probe.data, "nick");
                if (nick.Length == 0) nick = J.Str(probe.data, "nickname");
                var head = J.Str(probe.data, "headurl");
                if (prof != null)
                {
                    if (nick.Length > 0) prof["name"] = nick;
                    if (head.Length > 0) prof["avatar"] = head;
                    lock (_lock) _profile = (JsonObject)prof.DeepClone();
                }
                _http.Save();
            }

            return new JsonObject
            {
                ["ok"] = true,
                ["profile"] = prof?.DeepClone(),
                ["verified"] = probe.state == "ok",
                ["message"] = probe.state == "ok"
                    ? "登录成功"
                    : "凭证已保存，但平台没回确认（网络波动），播放失败就重新复制一次"
            };
        }

        private async Task<JsonNode> GetProfileAsync(bool force = false)
        {
            if (!IsLogged()) return null;
            lock (_lock) { if (_profile != null && !force) return _profile.DeepClone(); }

            var uin = MyUin();
            var o = new JsonObject { ["name"] = "", ["uin"] = uin, ["avatar"] = "", ["vip"] = false };

            var p = await ProbeAuthedAsync();
            if (p.state == "ok" && p.data != null)
            {
                var nick = J.Str(p.data, "nick");
                if (nick.Length == 0) nick = J.Str(p.data, "nickname");
                var avatar = J.Str(p.data, "headurl");
                if (avatar.Length == 0) avatar = J.Str(p.data, "avatar");
                o["name"] = nick;
                o["avatar"] = avatar;
                o["vip"] = Truthy(J.At(p.data, "isVip")) || Truthy(J.At(p.data, "vip")) || Truthy(J.At(p.data, "vipType"));
            }

            if (J.Str(o, "name").Length == 0)
            {
                var r = await _http.SendAsync(
                    "https://c.y.qq.com/rsc/fcgi-bin/fcg_user_created_diss?hostuin=" + uin
                    + "&format=json&inCharset=GB2312&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0");
                var host = J.Str(r.Json, "data.hostname");
                if (host.Length > 0) o["name"] = host;
            }
            if (J.Str(o, "name").Length == 0)
                o["name"] = uin.Length > 0 ? "QQ " + uin : "已登录";

            lock (_lock) _profile = (JsonObject)o.DeepClone();
            _http.MetaName = J.Str(o, "name");
            _http.Save();
            return o;
        }

        /* ================= 通用请求 ================= */

        /// <summary>
        /// 带登录态的 comm：缺 authst / 真实版本号 / uid 时，上游一律按未登录处理（code 80030）。
        /// </summary>
        private JsonObject AuthedComm()
        {
            var uin = MyUin();
            var key = MusicKey();

            var loginType = _http.Get("tmeLoginType");
            if (string.IsNullOrEmpty(loginType))
                loginType = key.StartsWith("W_X", StringComparison.Ordinal) ? "1" : "2";

            var comm = new JsonObject
            {
                ["ct"] = 11,
                ["cv"] = 14090008,
                ["v"] = 14090008,
                ["format"] = "json",
                ["inCharset"] = "utf-8",
                ["outCharset"] = "utf-8",
                ["notice"] = 0,
                ["platform"] = "yqq.json",
                ["needNewCode"] = 1,
                ["tmeAppID"] = "qqmusic",
                ["uid"] = uin,
                ["qq"] = uin,
                ["loginUin"] = uin
            };
            if (key.Length > 0)
            {
                comm["authst"] = key;
                comm["tmeLoginType"] = loginType;
            }
            return comm;
        }

        private async Task<JsonNode> MusicuAsync(string module, string method, JsonObject param)
        {
            var body = new JsonObject
            {
                ["comm"] = AuthedComm(),
                ["req_0"] = new JsonObject
                {
                    ["module"] = module,
                    ["method"] = method,
                    ["param"] = param ?? new JsonObject()
                }
            }.ToJsonString();

            JsonNode last = null;
            foreach (var api in Musicu)
            {
                var r = await _http.SendAsync(api, "POST", body);
                if (r.Json == null) continue;
                var res = J.At(r.Json, "req_0") ?? J.At(r.Json, module);
                if (res != null) return res;
                last = r.Json;
            }
            return last;
        }

        /// <summary>早期 cgi 形态：req 而非 req_0，参数直接落在 req.param</summary>
        private async Task<JsonNode> CgiAsync(string module, string method, JsonObject param)
        {
            var uin = MyUin();
            var body = new JsonObject
            {
                ["comm"] = new JsonObject
                {
                    ["ct"] = 24,
                    ["cv"] = 0,
                    ["format"] = "json",
                    ["uin"] = uin.Length > 0 ? JsonValue.Create(uin) : JsonValue.Create(0)
                },
                ["req"] = new JsonObject
                {
                    ["module"] = module,
                    ["method"] = method,
                    ["param"] = param ?? new JsonObject()
                }
            }.ToJsonString();

            var r = await _http.SendAsync("https://u.y.qq.com/cgi-bin/musicu.fcg", "POST", body);
            return r.Json;
        }

        /* ================= 歌单 ================= */

        private async Task<JsonNode> UserPlaylistsAsync()
        {
            if (!IsLogged()) return new JsonObject { ["code"] = -1, ["message"] = "请先登录 QQ 音乐" };

            // uin 必须是字符串，数值会触发上游 code 10006
            var res = await MusicuAsync("music.musicasset.PlaylistBaseRead", "GetPlaylistByUin",
                new JsonObject { ["uin"] = MyUin() });
            if (res == null)
                return new JsonObject { ["code"] = -1, ["message"] = "我的歌单接口无响应，请稍后重试" };

            var code = J.Num(res, "code", -1);
            if (code != 0)
            {
                var why = J.Str(res, "message");
                if (why.Length == 0) why = J.Str(res, "msg");
                if (why.Length == 0) why = "code " + code;
                return new JsonObject { ["code"] = -1, ["message"] = "读取我的歌单失败：" + why };
            }

            var own = new JsonArray();
            var seen = new HashSet<string>();
            if (J.At(res, "data.v_playlist") is JsonArray arr)
            {
                foreach (var p in arr)
                {
                    var id = J.Str(p, "tid");
                    if (id.Length == 0) id = J.Str(p, "dirId");
                    if (id.Length == 0) continue;

                    var name = J.Str(p, "dirName");
                    if (name.Length == 0) name = "未命名歌单";
                    var cover = J.Str(p, "bigpicUrl");
                    if (cover.Length == 0) cover = J.Str(p, "picUrl");
                    var dirId = J.Num(p, "dirId");

                    seen.Add(id);
                    own.Add(new JsonObject
                    {
                        ["id"] = id,
                        ["dirId"] = dirId,
                        ["name"] = name,
                        ["count"] = J.Num(p, "songNum"),
                        ["cover"] = cover,
                        ["special"] = dirId == 201,
                        ["kind"] = dirId == 201 ? "default" : "own"
                    });
                }
            }

            // 收藏的别人的歌单不在 GetPlaylistByUin 里，要单独读一次；失败不影响自建歌单
            var fav = new JsonArray();
            string favErr = "";
            try
            {
                fav = await FavPlaylistsAsync();
                var seenFav = new HashSet<string>();
                var uniq = new JsonArray();
                foreach (var x in fav)
                {
                    var id = J.Str(x, "id");
                    if (id.Length > 0 && !seen.Contains(id) && seenFav.Add(id)) uniq.Add(x.DeepClone());
                }
                /* 说明：这里必须覆盖 fav 本身，不能再 fav.Add 到 fav 上——
                 * 原来写成 foreach (var x in fav) { fav.Add(...) }，
                 * 边遍历边往同一个集合加元素，JsonArray 会抛「集合已修改」，
                 * 被外层 catch 静默吞掉，结果收藏歌单永远读不出来（用户反馈过）。
                 * 现在改成先收集到 uniq 再赋值，并且把错误带出去给人看。 */
                fav = uniq;
            }
            catch (Exception ex)
            {
                favErr = ex.Message;
                CzLog.Error("warn", "qq", "读取收藏歌单失败", ex.Message);
            }

            var list = new JsonArray();
            foreach (var x in own) list.Add(x.DeepClone());
            foreach (var x in fav) list.Add(x.DeepClone());

            var ok = new JsonObject
            {
                ["code"] = 0,
                ["list"] = list,
                ["total"] = list.Count,
                ["own"] = own.Count,
                ["fav"] = fav.Count
            };
            if (favErr.Length > 0) ok["favError"] = favErr;
            return ok;
        }

        /// <summary>
        /// 收藏的歌单走 PlaylistFavRead/GetPlaylistFavInfo。该接口不同版本字段名不一致
        /// （tid/dissid、dirName/name…），这里统一兜一遍。
        /// </summary>
        private async Task<JsonArray> FavPlaylistsAsync()
        {
            var outArr = new JsonArray();
            if (!IsLogged()) return outArr;

            var uin = MyUin();
            if (uin.Length == 0) return outArr;

            for (int page = 0; page < 6; page++)
            {
                var res = await MusicuAsync("music.musicasset.PlaylistFavRead", "GetPlaylistFavInfo",
                    new JsonObject { ["uin"] = uin, ["offset"] = page * 50, ["size"] = 50 });
                var data = J.At(res, "data");
                if (data == null) break;

                var arr = J.At(data, "v_list") as JsonArray
                          ?? J.At(data, "list") as JsonArray
                          ?? J.At(data, "playlists") as JsonArray
                          ?? new JsonArray();
                if (arr.Count == 0) break;

                foreach (var p in arr)
                {
                    var id = First(J.Str(p, "tid"), J.Str(p, "dissid"), J.Str(p, "dirId"),
                        J.Str(p, "content_id"), J.Str(p, "id"));
                    if (id.Length == 0 || id == "0") continue;

                    var name = First(J.Str(p, "name"), J.Str(p, "dirName"), J.Str(p, "dissname"),
                        J.Str(p, "title"), J.Str(p, "playlistName"));
                    if (name.Length == 0) name = "未命名歌单";

                    var count = J.Num(p, "songNum", J.Num(p, "songnum", J.Num(p, "song_cnt",
                        J.Num(p, "count", J.Num(p, "songCount", 0)))));
                    var cover = First(J.Str(p, "cover"), J.Str(p, "picUrl"), J.Str(p, "picurl"),
                        J.Str(p, "logo"), J.Str(p, "coverUrl"), J.Str(p, "imgurl"));
                    var creator = First(J.Str(p, "creator"), J.Str(p, "nick"), J.Str(p, "hostName"),
                        J.Str(p, "creatorName"));

                    outArr.Add(new JsonObject
                    {
                        ["id"] = id,
                        ["dirId"] = J.Num(p, "dirId"),
                        ["name"] = name,
                        ["count"] = count,
                        ["cover"] = cover,
                        ["creator"] = creator,
                        ["kind"] = "fav"
                    });
                }

                var hasMore = J.At(data, "hasmore") != null ? J.Num(data, "hasmore", 0) != 0
                    : J.At(data, "hasMore") != null && J.Num(data, "hasMore", 0) != 0;
                if (!hasMore || arr.Count < 50) break;
            }
            return outArr;
        }

        private async Task<JsonNode> PlaylistSongsAsync(string tid)
        {
            var uin = MyUin();
            var url = "https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg?type=1&json=1&utf8=1&onlysong=0"
                      + "&disstid=" + Uri.EscapeDataString(tid ?? "") + "&format=json&g_tk=5381&loginUin="
                      + (uin.Length > 0 ? uin : "0")
                      + "&hostUin=0&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0";

            var r = await _http.SendAsync(url);
            var cd = J.At(r.Json, "cdlist.0");
            if (cd == null)
            {
                var msg = J.Str(r.Json, "message");
                return new JsonObject { ["code"] = -1, ["message"] = msg.Length > 0 ? msg : "歌单读取失败" };
            }

            var songs = new JsonArray();
            if (J.At(cd, "songlist") is JsonArray raw)
            {
                foreach (var s in raw)
                {
                    var mid = J.Str(s, "songmid");
                    if (mid.Length == 0) mid = J.Str(s, "mid");
                    var title = J.Str(s, "songname");
                    if (title.Length == 0) title = J.Str(s, "name");
                    if (mid.Length == 0 || title.Length == 0) continue;

                    songs.Add(Song(mid, title, J.Str(s, "albummid"), s));
                }
            }

            return new JsonObject
            {
                ["code"] = 0,
                ["name"] = J.Str(cd, "dissname", "歌单"),
                ["cover"] = J.Str(cd, "logo"),
                ["sub"] = J.Str(cd, "dissname"),
                ["desc"] = HtmlTag.Replace(J.Str(cd, "desc"), ""),
                ["list"] = songs,
                ["total"] = J.Num(cd, "songnum", songs.Count)
            };
        }

        /* ================= 榜单 / 搜索 ================= */

        private async Task<JsonNode> ToplistAsync(long topid, int n)
        {
            var id = topid > 0 ? topid : 26;
            var url = "https://c.y.qq.com/v8/fcg-bin/fcg_v8_toplist_cp.fcg?topid=" + id
                      + "&format=json&platform=yqq&needNewCode=0&tpl=3&page=detail&type=top&song_begin=0&song_num="
                      + (n > 0 ? n : 20);

            var r = await _http.SendAsync(url);
            if (r.Json == null || J.Num(r.Json, "code", -1) != 0)
                return new JsonObject { ["code"] = -1, ["message"] = "排行榜读取失败，稍后再试", ["list"] = new JsonArray() };

            var songs = new JsonArray();
            if (J.At(r.Json, "songlist") is JsonArray raw)
            {
                foreach (var x in raw)
                {
                    var s = J.At(x, "data");
                    if (s == null) continue;
                    var mid = J.Str(s, "songmid");
                    if (mid.Length == 0) mid = J.Str(s, "mid");
                    var title = HtmlTag.Replace(J.Str(s, "songname"), "");
                    if (title.Length == 0) title = HtmlTag.Replace(J.Str(s, "name"), "");
                    if (mid.Length == 0 || title.Length == 0) continue;

                    songs.Add(Song(mid, title, J.Str(s, "albummid"), s));
                }
            }

            var name = J.Str(r.Json, "topinfo.ListName");
            if (name.Length == 0) name = J.Str(r.Json, "topinfo.listname");
            if (name.Length == 0) name = "QQ 音乐排行榜";

            return new JsonObject { ["code"] = 0, ["name"] = name, ["list"] = songs, ["total"] = songs.Count };
        }

        /// <summary>标题归一：砍掉「｜《…》」「【Hi-Res】」「(Live)」这类后缀，用于同名歌曲兜底</summary>
        private static string TitleKey(string title)
        {
            var t = (title ?? "").Trim();
            foreach (var sep in new[] { "｜", "|", "【", "[", "（", "(" })
            {
                var i = t.IndexOf(sep, StringComparison.Ordinal);
                if (i > 0) t = t.Substring(0, i);
            }
            return t.Replace(" ", "").Trim().ToLowerInvariant();
        }

        private async Task<JsonNode> SearchSongsAsync(string keyword, int page, int n)
        {
            // 旧的 client_search_cp 已下线（500 空 body），换 client_search 的 search_cp。
            // 字段名与旧接口一致（songmid/songname/singer/albummid/interval），多页可用。
            var url = "https://c.y.qq.com/soso/fcgi-bin/search_cp?w=" + Uri.EscapeDataString(keyword ?? "")
                      + "&format=json&n=" + n + "&p=" + page;

            var r = await _http.SendAsync(url);
            var songs = new JsonArray();
            if (J.At(r.Json, "data.song.list") is JsonArray raw)
            {
                // 有些曲目（无专辑单曲、DJ 版、授权版）上游 albummid 直接是空的，
                // 封面就拼不出来。用同一批结果里「同名歌曲」的专辑 mid 兜底：
                // 例如「魔女大冒险｜《王者荣耀》…【Hi-Res】」可以借到「魔女大冒险」的专辑封面。
                var albumByTitle = new Dictionary<string, string>();
                foreach (var s in raw)
                {
                    var am = J.Str(s, "albummid");
                    if (am.Length == 0) continue;
                    var k = TitleKey(HtmlTag.Replace(J.Str(s, "songname"), ""));
                    if (k.Length >= 2 && !albumByTitle.ContainsKey(k)) albumByTitle[k] = am;
                }

                foreach (var s in raw)
                {
                    var mid = J.Str(s, "songmid");
                    if (mid.Length == 0) mid = J.Str(s, "mid");
                    var title = HtmlTag.Replace(J.Str(s, "songname"), "");
                    if (title.Length == 0) title = HtmlTag.Replace(J.Str(s, "name"), "");
                    if (mid.Length == 0 || title.Length == 0) continue;

                    var albumMid = J.Str(s, "albummid");
                    if (albumMid.Length == 0)
                    {
                        var k = TitleKey(title);
                        if (k.Length >= 2 && albumByTitle.TryGetValue(k, out var fallback)) albumMid = fallback;
                    }

                    songs.Add(Song(mid, title, albumMid, s));
                }
            }

            var total = J.Num(r.Json, "data.song.totalnum");
            return new JsonObject
            {
                ["code"] = 0,
                ["list"] = songs,
                ["total"] = total > 0 ? total : songs.Count,
                ["page"] = page,
                ["hasMore"] = songs.Count >= n
            };
        }

        /// <summary>
        /// 歌单搜索：search_type=3 → body.songlist.list。
        /// 必须带登录态，未登录时该接口返回空列表（公开接口 search_cp 只返回歌曲，搜不到歌单）。
        /// </summary>
        private async Task<JsonNode> SearchPlaylistsAsync(string keyword, int page, int n)
        {
            if (!IsLogged())
                return new JsonObject
                {
                    ["code"] = -1,
                    ["message"] = "QQ 音乐歌单搜索需要先登录",
                    ["list"] = new JsonArray(),
                    ["total"] = 0,
                    ["page"] = page
                };

            var d = await CgiAsync("music.search.SearchCgiService", "DoSearchForQQMusicDesktop", new JsonObject
            {
                ["query"] = keyword ?? "",
                ["num_per_page"] = n,
                ["page_num"] = page,
                ["search_type"] = 3
            });

            var sl = J.At(d, "req.data.body.songlist");
            var raw = J.At(sl, "list") as JsonArray ?? new JsonArray();

            var list = new JsonArray();
            foreach (var p in raw)
            {
                var id = First(J.Str(p, "dissid"), J.Str(p, "tid"));
                var name = HtmlTag.Replace(J.Str(p, "dissname"), "");
                if (name.Length == 0) name = HtmlTag.Replace(J.Str(p, "title"), "");
                if (id.Length == 0 || name.Length == 0) continue;

                var cover = First(J.Str(p, "imgurl"), J.Str(p, "cover")).Replace("http://", "https://");
                var creator = J.Str(p, "creator.name");
                if (creator.Length == 0) creator = J.Str(p, "creator.nick");
                if (creator.Length == 0) creator = J.Str(p, "nickname");

                list.Add(new JsonObject
                {
                    ["id"] = "qqpl-" + id,
                    ["plId"] = id,
                    ["source"] = "qq",
                    ["name"] = name,
                    ["cover"] = cover,
                    ["count"] = J.Num(p, "song_count", J.Num(p, "songnum", 0)),
                    ["playCount"] = J.Num(p, "listennum"),
                    ["creator"] = creator,
                    ["desc"] = Cut(J.Str(p, "introduction"), 80)
                });
            }

            return new JsonObject
            {
                ["code"] = 0,
                ["list"] = list,
                ["total"] = J.Num(sl, "sum"),
                ["page"] = page,
                ["hasMore"] = raw.Count >= n
            };
        }

        /* ================= 歌手 ================= */

        /// <summary>歌手搜索：DoSearchForQQMusicDesktop 的 search_type=1 返回 singer 列表。
        /// 实测枚举：0=单曲 1=歌手 2=专辑 3=歌单。匿名也能出结果，但高频会被上游 code 2001 拦，
        /// 所以登录态下更稳（登录后 CgiAsync 会带 uin）。</summary>
        private async Task<JsonNode> SearchArtistsAsync(string keyword, int page, int n)
        {
            page = page < 1 ? 1 : page;

            /* 未登录时匿名也能搜到歌手，但点进去的歌基本都放不了，
             * 而且匿名请求容易撞上游限流（code 2001），不如直接说清要先登录。 */
            if (!IsLogged())
                return new JsonObject
                {
                    ["code"] = -1,
                    ["message"] = "QQ 音乐需要先登录才能搜歌手",
                    ["list"] = new JsonArray()
                };

            var d = await CgiAsync("music.search.SearchCgiService", "DoSearchForQQMusicDesktop", new JsonObject
            {
                ["query"] = keyword ?? "",
                ["num_per_page"] = n,
                ["page_num"] = page,
                ["search_type"] = 1
            });

            // CgiAsync 返回的是整个 musicu 应答，业务字段在 req 下面
            var code = J.Num(d, "req.code", -1);
            var sg = J.At(d, "req.data.body.singer");
            if (code != 0 || sg == null)
                return new JsonObject
                {
                    ["code"] = code == 0 ? -1 : code,
                    ["message"] = code == 2001
                        ? "QQ 音乐搜索被限流了，稍等一会再试"
                        : ("QQ 音乐歌手搜索不可用" + (code > 0 ? "（code " + code + "）" : "")),
                    ["list"] = new JsonArray()
                };

            var list = new JsonArray();
            if (J.At(sg, "list") is JsonArray arr)
                foreach (var a in arr)
                {
                    if (a == null) continue;
                    var mid = First(J.Str(a, "singerMID"), J.Str(a, "singerMid"), J.Str(a, "mid"));
                    var name = HtmlTag.Replace(First(J.Str(a, "singerName"), J.Str(a, "name")), "");
                    if (mid.Length == 0 || name.Length == 0) continue;

                    var pic = First(J.Str(a, "singerPic"), J.Str(a, "pic"), J.Str(a, "avatarUrl"))
                        .Replace("http://", "https://");

                    list.Add(new JsonObject
                    {
                        ["id"] = "qqar-" + mid,
                        ["rawId"] = mid,
                        ["source"] = "qq",
                        ["name"] = name,
                        ["cover"] = pic,
                        ["songCount"] = J.Num(a, "songNum"),
                        ["albumCount"] = J.Num(a, "albumNum"),
                        ["alias"] = ""
                    });
                }

            return new JsonObject
            {
                ["code"] = 0,
                ["list"] = list,
                ["page"] = page,
                ["total"] = J.Num(sg, "total"),
                ["more"] = list.Count >= n
            };
        }

        /// <summary>歌手热门歌曲：取前 50 首（order=1 = 按热度）。
        /// 注意模块名：music.web_singer_info_srv.WebSingerInfoSrv 的 GetSingerSongList
        /// 现在固定返回 500003（上游把方法废了），能用的同签名接口在
        /// music.musichallSong.SongListInter 下，返回 songList[].songInfo，
        /// 字段与搜索单曲一致，可直接复用 Song()。</summary>
        private async Task<JsonNode> ArtistSongsAsync(string id)
        {
            if (!IsLogged())
                return new JsonObject { ["code"] = -1, ["message"] = "QQ 音乐需要先登录才能看歌手歌曲", ["list"] = new JsonArray() };

            var mid = (id ?? "").Trim();
            if (mid.StartsWith("qqar-", StringComparison.Ordinal)) mid = mid.Substring(5);
            if (mid.Length == 0)
                return new JsonObject { ["code"] = -1, ["message"] = "歌手标识无效", ["list"] = new JsonArray() };

            var res = await MusicuAsync("music.musichallSong.SongListInter", "GetSingerSongList",
                new JsonObject { ["singerMid"] = mid, ["begin"] = 0, ["num"] = 50, ["order"] = 1 });

            if (res == null)
                return new JsonObject { ["code"] = -1, ["message"] = "歌手歌曲接口无响应，请稍后重试", ["list"] = new JsonArray() };

            var code = J.Num(res, "code", -1);
            var data = J.At(res, "data");
            var songs = new JsonArray();
            if (J.At(data, "songList") is JsonArray arr)
                foreach (var it in arr)
                {
                    if (it == null) continue;
                    var si = J.At(it, "songInfo") ?? it;
                    var smid = J.Str(si, "mid");
                    var title = HtmlTag.Replace(J.Str(si, "name"), "");
                    if (title.Length == 0) title = HtmlTag.Replace(J.Str(si, "title"), "");
                    if (smid.Length == 0 || title.Length == 0) continue;
                    songs.Add(Song(smid, title, J.Str(si, "album.mid"), si));
                }

            var o = new JsonObject
            {
                ["code"] = (code == 0 || songs.Count > 0) ? 0 : code,
                ["list"] = songs,
                ["count"] = songs.Count,
                ["total"] = J.Num(data, "totalNum")
            };
            if (songs.Count == 0)
            {
                var why = J.Str(res, "message");
                o["message"] = code != 0 && why.Length > 0
                    ? "读取歌手歌曲失败：" + why
                    : "这个歌手暂时没有可播放的歌曲（可能没登录或歌曲都无版权）";
            }
            return o;
        }

        /* ================= 播放地址 ================= */

        /// <summary>给下载管理用：直接取原始音频地址（不换本地代理 token）</summary>
        internal Task<JsonNode> ResolveAudioAsync(string id) =>
            SongUrlAsync(Regex.Replace(id ?? "", "^qq-", ""));

        private async Task<JsonNode> SongUrlAsync(string mid)
        {
            if (string.IsNullOrEmpty(mid)) return new JsonObject { ["code"] = -1, ["message"] = "缺少歌曲标识" };
            if (!IsLogged())
                return new JsonObject { ["code"] = -1, ["message"] = "QQ 音乐需要登录后才能播放，先在「登录」里扫码" };

            var uin = MyUin();
            var key = MusicKey();
            var guid = (1000000000 + DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() % 800000000)
                .ToString(CultureInfo.InvariantCulture);

            var comm = AuthedComm();
            comm["uin"] = uin.Length > 0 ? uin : "0";
            comm["ct"] = 24;
            comm["cv"] = 14090008;
            comm["v"] = 14090008;

            var body = new JsonObject
            {
                ["comm"] = comm,
                ["req_0"] = new JsonObject
                {
                    ["module"] = "vkey.GetVkeyServer",
                    ["method"] = "CgiGetVkey",
                    ["param"] = new JsonObject
                    {
                        ["guid"] = guid,
                        ["songmid"] = new JsonArray { mid },
                        ["songtype"] = new JsonArray { 0 },
                        ["uin"] = uin,
                        ["loginflag"] = 1,
                        ["platform"] = "20"
                    }
                }
            }.ToJsonString();

            JsonNode data = null;
            foreach (var api in Musicu)
            {
                var r = await _http.SendAsync(api, "POST", body);
                data = J.At(r.Json, "req_0.data");
                if (data != null) break;
            }

            var info = J.At(data, "midurlinfo.0");
            var purl = J.Str(info, "purl");
            if (purl.Length == 0)
                return new JsonObject
                {
                    ["code"] = -1,
                    ["message"] = "这首歌没有可播放的音源（可能无版权或需要会员），换一首试试"
                };

            var sip = J.Str(data, "sip.0");
            if (sip.Length == 0) sip = "https://ws.stream.qqmusic.qq.com/";

            var quality = Regex.IsMatch(purl, @"\.flac", RegexOptions.IgnoreCase) ? "SQ 无损"
                : Regex.IsMatch(purl, @"\.m4a", RegexOptions.IgnoreCase) ? "HQ 高品质"
                : "标准音质";

            return new JsonObject { ["code"] = 0, ["url"] = sip + purl, ["quality"] = quality };
        }

        /// <summary>与旧引擎 /api/qq/stream 一致：换成 token，前端只认 /audio/ 短地址</summary>
        private async Task<JsonNode> StreamAsync(string id)
        {
            var mid = Regex.Replace(id ?? "", "^qq-", "");
            var r = await SongUrlAsync(mid);
            if (J.Num(r, "code", -1) != 0) return r;

            var token = _engine.Tokens.AddAudio(J.Str(r, "url"), "https://y.qq.com/", qq: true);
            return new JsonObject { ["code"] = 0, ["src"] = "/audio/" + token, ["quality"] = J.Str(r, "quality") };
        }

        /* ================= 评论 ================= */

        /// <summary>
        /// 评论接口要数字 songid 而不是 songmid。搜索结果与歌单里都带 songid，
        /// 但老数据/收藏可能只有 mid，这里再查一次单曲详情补上。
        /// </summary>
        private async Task<string> SongIdOfAsync(string mid)
        {
            var m = Regex.Replace(mid ?? "", "^qq-", "").Trim();
            if (m.Length == 0) return "";
            if (Regex.IsMatch(m, @"^\d+$")) return m;

            var r = await _http.SendAsync("https://c.y.qq.com/v8/fcg-bin/fcg_play_single_song.fcg?songmid="
                                          + Uri.EscapeDataString(m) + "&format=json&platform=yqq&needNewCode=0");
            var s = J.At(r.Json, "data.0");
            var id = J.Str(s, "id");
            if (id.Length == 0) id = J.Str(s, "songid");
            return id;
        }

        /// <summary>
        /// 老的 fcg_global_comment_hot 已下线（404），改走 musicu 的 globalComment.CommentRead。
        /// 新版分页不是 pageNum，而是游标 lastCommentSeqNo = 上一页最后一条的 SeqNo。
        /// </summary>
        private async Task<JsonNode> CommentsAsync(string mid, int page, string cursor)
        {
            var sid = await SongIdOfAsync(mid);
            if (sid.Length == 0)
                return new JsonObject
                {
                    ["code"] = -1,
                    ["message"] = "这首歌没有对应的评论（找不到歌曲 ID）",
                    ["list"] = new JsonArray()
                };

            var comm = new JsonObject
            {
                ["ct"] = 24,
                ["cv"] = 4747474,
                ["v"] = 4747474,
                ["format"] = "json",
                ["inCharset"] = "utf-8",
                ["outCharset"] = "utf-8",
                ["notice"] = 0,
                ["platform"] = "yqq.json",
                ["needNewCode"] = 1,
                ["uin"] = MyUin().Length > 0 ? MyUin() : "0",
                ["g_tk_new_20200303"] = 5381,
                ["g_tk"] = 5381
            };

            var body = new JsonObject
            {
                ["comm"] = comm,
                ["req_1"] = new JsonObject
                {
                    ["module"] = "music.globalComment.CommentRead",
                    ["method"] = "GetNewCommentList",
                    ["param"] = new JsonObject
                    {
                        ["bizType"] = 1,
                        ["bizId"] = sid,
                        ["lastCommentSeqNo"] = cursor ?? "",
                        ["pageSize"] = 20,
                        ["pageNum"] = 0,
                        ["from"] = 0,
                        ["cmtType"] = 1
                    }
                }
            }.ToJsonString();

            JsonNode res = null;
            foreach (var api in Musicu)
            {
                var r = await _http.SendAsync(api, "POST", body);
                res = J.At(r.Json, "req_1");
                if (res != null) break;
            }

            if (res == null)
                return new JsonObject { ["code"] = -1, ["message"] = "评论接口没有响应，稍后再试", ["list"] = new JsonArray() };

            var code = J.Num(res, "code", -1);
            if (code != 0)
            {
                var msg = code == 40000 ? "这首歌的评论区不开放"
                    : code == 10000 ? "评论接口需要登录，先在「登录」里扫码"
                    : "评论读取失败（code " + code + "）";
                return new JsonObject { ["code"] = code, ["message"] = msg, ["list"] = new JsonArray() };
            }

            var d = J.At(res, "data");
            var cl = J.At(d, "CommentList");
            var arr = J.At(cl, "Comments") as JsonArray ?? new JsonArray();

            var list = new JsonArray();
            string lastSeq = "";
            foreach (var c in arr)
            {
                var text = Clean(J.Str(c, "Content"));
                if (text.Length == 0) continue;

                var replies = new JsonArray();
                var src = J.At(c, "RepliedComments") as JsonArray ?? J.At(c, "SubComments") as JsonArray;
                if (src != null)
                {
                    foreach (var rr in src.Take(3))
                    {
                        var rt = Clean(J.Str(rr, "Content"));
                        if (rt.Length == 0) continue;
                        replies.Add(new JsonObject { ["user"] = J.Str(rr, "Nick"), ["text"] = rt });
                    }
                }

                var seq = J.Str(c, "SeqNo");
                var cmId = J.Str(c, "CmId");
                if (cmId.Length == 0) cmId = seq;

                list.Add(new JsonObject
                {
                    ["id"] = cmId,
                    ["user"] = J.Str(c, "Nick", "QQ 音乐用户"),
                    ["avatar"] = J.Str(c, "Avatar"),
                    ["text"] = text,
                    ["like"] = J.Num(c, "PraiseNum"),
                    ["time"] = FmtDate(J.Num(c, "PubTime")),
                    ["replies"] = replies
                });
                if (seq.Length > 0) lastSeq = seq;
            }

            var total = J.Num(d, "TotalCmNum");
            if (total == 0) total = J.Num(cl, "Total");

            var hasMore = J.Num(cl, "HasMore", 0) != 0 && lastSeq.Length > 0 && lastSeq != (cursor ?? "");

            return new JsonObject
            {
                ["code"] = 0,
                ["list"] = list,
                ["total"] = total,
                ["page"] = page,
                ["more"] = hasMore,
                ["cursor"] = lastSeq
            };
        }

        /* ================= 歌词 ================= */

        public async Task<JsonNode> LyricAsync(string mid)
        {
            if (string.IsNullOrEmpty(mid)) return new JsonObject { ["type"] = "", ["lines"] = new JsonArray() };

            var dir = Path.Combine(CzPaths.DataDir, "cache", "lyric");
            var hash = Convert.ToHexString(MD5.HashData(Encoding.UTF8.GetBytes("qq-" + mid))).ToLowerInvariant();
            var cacheFile = Path.Combine(dir, hash + ".json");

            try
            {
                var fresh = await FetchLyricAsync(mid);
                if (J.At(fresh, "lines") is JsonArray lines && lines.Count > 0)
                {
                    try
                    {
                        Directory.CreateDirectory(dir);
                        File.WriteAllText(cacheFile, fresh.ToJsonString(), new UTF8Encoding(false));
                    }
                    catch { }
                    return fresh;
                }
            }
            catch { }

            try
            {
                if (File.Exists(cacheFile))
                {
                    var cached = CloudHttp.ParseJson(File.ReadAllText(cacheFile));
                    if (J.At(cached, "lines") is JsonArray cl && cl.Count > 0)
                    {
                        var o = (JsonObject)cached.DeepClone();
                        o["fromCache"] = true;
                        return o;
                    }
                }
            }
            catch { }

            return new JsonObject { ["type"] = "", ["lines"] = new JsonArray() };
        }

        private async Task<JsonNode> FetchLyricAsync(string mid)
        {
            var url = "https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid="
                      + Uri.EscapeDataString(mid) + "&format=json&nobase64=1&g_tk=5381";

            var r = await _http.SendAsync(url, "GET", null, null, "https://y.qq.com/portal/player.html");

            var raw = J.Str(r.Json, "lyric");
            if (raw.Length == 0) raw = J.Str(r.Json, "lrc");
            if (raw.Length == 0)
            {
                // 未开 nobase64 时会返回 base64
                var b = J.Str(r.Json, "lyric");
                if (b.Length > 0)
                {
                    try { raw = Encoding.UTF8.GetString(Convert.FromBase64String(b)); } catch { }
                }
            }
            if (raw.Length == 0) return new JsonObject { ["type"] = "", ["lines"] = new JsonArray() };

            raw = Unescape(raw);

            var lines = ParseLrc(raw);
            var transRaw = J.Str(r.Json, "trans");
            if (transRaw.Length > 0)
            {
                var trans = ParseLrc(Unescape(transRaw));
                var map = new Dictionary<string, string>();
                foreach (var t in trans)
                {
                    var k = Math.Round(J.Dbl(t, "t") * 100) / 100;
                    map[k.ToString("0.00", CultureInfo.InvariantCulture)] = J.Str(t, "text");
                }
                foreach (var l in lines)
                {
                    var k = (Math.Round(J.Dbl(l, "t") * 100) / 100).ToString("0.00", CultureInfo.InvariantCulture);
                    var tr = map.TryGetValue(k, out var v) ? v : "";
                    l["trans"] = tr;
                }
            }

            return new JsonObject { ["type"] = "lrc", ["lines"] = lines };
        }

        /// <summary>
        /// QQ 的 LRC：支持 [mm:ss.xx] / [mm:ss:xx] / [hh:mm:ss.xxx]；同一时间戳的多行合并成 "a / b"。
        /// 与旧引擎逐行对齐，行结束时间取下一条，末行 +6 秒。
        /// </summary>
        internal static JsonArray ParseLrc(string text)
        {
            var items = new List<(double t, string text)>();

            foreach (var line in Regex.Split(text ?? "", @"\r?\n"))
            {
                var stamps = new List<double>();
                int lastEnd = 0;

                foreach (Match m in Regex.Matches(line, @"\[([^\]]+)\]"))
                {
                    var t = StampSec(m.Groups[1].Value);
                    if (t != null)
                    {
                        stamps.Add(t.Value);
                        lastEnd = m.Index + m.Length;
                    }
                }
                if (stamps.Count == 0) continue;

                var lyric = lastEnd < line.Length ? line.Substring(lastEnd).Trim() : "";
                if (lyric.Length == 0) continue;

                foreach (var t in stamps) items.Add((t, lyric));
            }

            items.Sort((a, b) => a.t.CompareTo(b.t));

            // 合并同一时间的重复行
            var merged = new List<(double t, string text)>();
            foreach (var it in items)
            {
                if (merged.Count > 0)
                {
                    var prev = merged[merged.Count - 1];
                    if (Math.Abs(prev.t - it.t) < 0.01)
                    {
                        if (!prev.text.Contains(it.text)) merged[merged.Count - 1] = (prev.t, prev.text + " / " + it.text);
                        continue;
                    }
                }
                merged.Add(it);
            }

            var arr = new JsonArray();
            for (int i = 0; i < merged.Count; i++)
            {
                double end = i + 1 < merged.Count ? merged[i + 1].t : merged[i].t + 6;
                arr.Add(new JsonObject
                {
                    ["t"] = Math.Round(merged[i].t, 3),
                    ["end"] = Math.Round(end, 3),
                    ["text"] = merged[i].text,
                    ["words"] = new JsonArray { new JsonObject { ["t"] = Math.Round(merged[i].t, 3), ["text"] = merged[i].text } },
                    ["trans"] = ""
                });
            }
            return arr;
        }

        private static double? StampSec(string raw)
        {
            var parts = (raw ?? "").Split(':');
            if (parts.Length < 2) return null;

            if (!double.TryParse(parts[parts.Length - 1], NumberStyles.Any, CultureInfo.InvariantCulture, out var sec)) return null;
            if (!int.TryParse(parts[parts.Length - 2], NumberStyles.Any, CultureInfo.InvariantCulture, out var min)) return null;
            int hr = 0;
            if (parts.Length > 2)
            {
                if (!int.TryParse(parts[0], NumberStyles.Any, CultureInfo.InvariantCulture, out hr)) return null;
            }
            return hr * 3600 + min * 60 + sec;
        }

        /* ================= 跨源歌词兜底适配 ================= */

        public async Task<List<JsonObject>> SearchForLyricAsync(string query, int limit)
        {
            var node = await SearchSongsAsync(query, 1, Math.Max(limit + 8, 20));
            var outList = new List<JsonObject>();
            if (J.At(node, "list") is JsonArray arr)
            {
                foreach (var s in arr.Take(limit))
                {
                    if (s is not JsonObject o) continue;
                    // 这里要 rawId：上游用它回查歌词，带前缀的 id 直接给了会查不到
                    outList.Add(new JsonObject
                    {
                        ["id"] = J.Str(o, "id"),
                        ["rawId"] = J.Str(o, "mid"),
                        ["title"] = J.Str(o, "title"),
                        ["author"] = J.Str(o, "author"),
                        ["durationMs"] = J.Num(o, "durationMs"),
                        ["play"] = J.Num(o, "play"),
                        ["source"] = "qq"
                    });
                }
            }
            return outList;
        }

        public async Task<(string type, JsonArray lines)> LyricByIdAsync(string rawId)
        {
            var node = await LyricAsync(rawId);
            return (J.Str(node, "type"), J.At(node, "lines") as JsonArray ?? new JsonArray());
        }

        /* ================= 路由 ================= */

        public async Task<bool> HandleAsync(CzRequest req, string p, CzResponse res)
        {
            // 通用评论入口：QQ 只有按 source 分流这一条
            if (p == "/api/comments")
            {
                if ((req.Q("source") ?? "").ToLowerInvariant() != "qq") return false;
                res.SetJson(await CommentsAsync(req.Q("id"), req.QInt("page", 1), req.Q("cursor") ?? ""));
                return true;
            }

            if (!p.StartsWith("/api/qq/", StringComparison.Ordinal)) return false;

            switch (p)
            {
                case "/api/qq/status":
                    res.SetJson(new JsonObject
                    {
                        ["logged"] = IsLogged(),
                        ["profile"] = (await GetProfileAsync())?.DeepClone()
                    });
                    return true;

                case "/api/qq/qr/generate":
                    res.SetJson(await QrGenerateAsync());
                    return true;

                case "/api/qq/qr/poll":
                    res.SetJson(await QrPollAsync(req.Q("key")));
                    return true;

                case "/api/qq/logout":
                    res.SetJson(Logout());
                    return true;

                case "/api/qq/import-cookie":
                    res.SetJson(await ImportCookieAsync(req.Q("cookie")));
                    return true;

                case "/api/qq/playlists":
                    res.SetJson(await UserPlaylistsAsync());
                    return true;

                case "/api/qq/playlist":
                    res.SetJson(await PlaylistSongsAsync(req.Q("id")));
                    return true;

                case "/api/qq/toplist":
                    res.SetJson(await ToplistAsync(req.QInt("id", 26), req.QInt("n", 20)));
                    return true;

                case "/api/qq/comments":
                    res.SetJson(await CommentsAsync(req.Q("id"), req.QInt("page", 1), req.Q("cursor") ?? ""));
                    return true;

                case "/api/qq/search":
                    res.SetJson(await SearchSongsAsync(req.Q("keyword") ?? "", req.QInt("page", 1), 30));
                    return true;

                case "/api/qq/search-playlist":
                    res.SetJson(await SearchPlaylistsAsync(req.Q("keyword") ?? "", req.QInt("page", 1), 30));
                    return true;

                case "/api/qq/search-artist":
                    res.SetJson(await SearchArtistsAsync(req.Q("keyword") ?? "", req.QInt("page", 1), 30));
                    return true;

                case "/api/qq/artist-songs":
                    res.SetJson(await ArtistSongsAsync(req.Q("id")));
                    return true;

                case "/api/qq/url":
                    res.SetJson(await SongUrlAsync(req.Q("id")));
                    return true;

                case "/api/qq/stream":
                    res.SetJson(await StreamAsync(req.Q("id")));
                    return true;

                case "/api/qq/lyric":
                    res.SetJson(await LyricAsync(req.Q("id")));
                    return true;
            }
            return false;
        }

        /* ================= 小工具 ================= */

        private static JsonObject Song(string mid, string title, string albumMid, JsonNode s)
        {
            var interval = J.Num(s, "interval");
            if (interval == 0) interval = J.Num(s, "duration");

            var author = "";
            if (J.At(s, "singer") is JsonArray singers)
                author = string.Join(" / ", singers.Select(x => J.Str(x, "name")).Where(x => x.Length > 0));

            var album = J.Str(s, "albumname");
            if (album.Length == 0) album = J.Str(s, "album.name");
            if (albumMid.Length == 0) albumMid = J.Str(s, "album.mid");

            return new JsonObject
            {
                ["id"] = "qq-" + mid,
                ["mid"] = mid,
                ["source"] = "qq",
                ["title"] = title,
                ["author"] = author,
                ["album"] = album,
                ["pic"] = Cover(albumMid),
                ["durationSec"] = interval,
                ["duration"] = FmtDur(interval),
                ["durationMs"] = interval * 1000,
                ["play"] = J.Num(s, "listennum", J.Num(s, "playCount", 0))
            };
        }

        private static string Cover(string albumMid) =>
            string.IsNullOrEmpty(albumMid) ? "" : "https://y.gtimg.cn/music/photo_new/T002R300x300M000" + albumMid + ".jpg";

        private static string FmtDur(long sec)
        {
            var n = Math.Max(0, sec);
            return (n / 60).ToString("00", CultureInfo.InvariantCulture) + ":" + (n % 60).ToString("00", CultureInfo.InvariantCulture);
        }

        private static string FmtDate(long sec)
        {
            if (sec <= 0) return "";
            try
            {
                return DateTimeOffset.FromUnixTimeSeconds(sec).ToLocalTime().ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
            }
            catch { return ""; }
        }

        private static string Clean(string s) =>
            Regex.Replace((s ?? "").Replace("[图片]", "[图]"), @"\s+", " ").Trim();

        private static string Cut(string s, int n) => string.IsNullOrEmpty(s) || s.Length <= n ? (s ?? "") : s.Substring(0, n);

        private static string First(params string[] xs)
        {
            foreach (var x in xs) if (!string.IsNullOrWhiteSpace(x)) return x;
            return "";
        }

        /// <summary>JS 的 !!v：0 / "" / false / null 都算假</summary>
        private static bool Truthy(JsonNode v)
        {
            if (v == null) return false;
            var s = J.Str(v, "");
            return s.Length > 0 && s != "0" && s != "false";
        }

        private static string Unescape(string s) => (s ?? "")
            .Replace("&#39;", "'").Replace("&apos;", "'").Replace("&quot;", "\"")
            .Replace("&lt;", "<").Replace("&gt;", ">").Replace("&amp;", "&");
    }
}

using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

namespace OrangeJuiceMusic.Engine.Sources
{
    /// <summary>
    /// 视频音源 B —— 与旧引擎 bili-core.js 行为对应。
    /// 路由是通用路径（/api/search、/api/playurl、/api/video …），前端不区分源。
    /// </summary>
    internal sealed class SourceB : ICzSource, ICzStatusProvider
    {
        private const string Api = "https://api.bilibili.com";
        private const string Passport = "https://passport.bilibili.com";
        private const string Referer = "https://www.bilibili.com/";

        /// <summary>wbi 签名用的固定重排表（对方算法要求，顺序不能改）</summary>
        private static readonly int[] MixinOrder =
        {
            46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39,
            12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63,
            57, 62, 11, 36, 20, 34, 44, 52
        };

        private static readonly Dictionary<int, string> QnName = new()
        {
            [112] = "1080P+", [80] = "1080P", [74] = "720P60", [64] = "720P", [32] = "480P", [16] = "360P"
        };

        private static readonly Regex MusicTname = new(
            "音乐|MV|翻唱|演奏|VOCALOID|电音|说唱|原创|轻音乐|古风|伴奏|纯音乐|合唱|器乐|民乐|爵士|DJ",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private static readonly Regex NonMusicTname = new(
            "鬼畜|游戏|生活|影视|电影|电视剧|纪录片|知识|科技|数码|美食|动物|时尚|舞蹈|资讯|娱乐|搞笑|体育|汽车|绘画|手工|三农|健身|户外|萌宠|亲子|情感|财经|职场|摄影|设计|学习|公开课|演讲|访谈|新闻",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private static readonly Regex NonMusicTitle = new(
            "(直播|录播|回放|解说|reaction|反应|采访|花絮|vlog|教程|教学|指法|谱子|一小时|1小时|小时循环|助眠|白噪音|电台|播客|相声|有声书|广播剧|电影|电视剧|预告|混剪|鬼畜|游戏|搞笑|挑战|开箱|纪录片|盘点|榜单|排行榜|合集向|合集|合辑|搬运|字幕组|一口气|带你听|听完|串烧|精选|年度|洗脑|背景视频|素材|无水印|可商用|翻跳|舞蹈|MV首发预告|全镜头|切片|穿搭|排名|已确定|到底是|为什么|怎么|如何|解析|科普|乐理|教学向|访谈|彩排|后台|日常记录|纯享|后台播放)",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private static readonly Regex MusicHint = new(
            "(MV|官方|无损|音质|HiRes|HIFI|4K|1080P|60帧|动态歌词|歌词版|歌词|纯音乐|钢琴|吉他|翻唱|live|现场|单曲|专辑|原曲|完整版|高音质)",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private static readonly Regex FallbackBlock = new(
            "(鼓谱|谱子|曲谱|简谱|吉他谱|钢琴谱|教学|教程|指法|乐理|和弦|扒带|伴奏制作|remix教学|剪辑教程|调音|混音教程|翻跳|舞蹈|挑战|盘点|排行|榜单|TOP\\s*\\d|十大|合集|合辑|串烧|一小时|1小时|小时循环|纯享|切片|片段合集|鬼畜|搞笑|解说|reaction|直播|录播|回放|相声|有声书|广播剧|播客|电台|助眠|白噪音|素材|无水印|可商用|背景视频)",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private static readonly Regex FallbackGood = new(
            "(无损|Hi-?Res|HIFI|高音质|音质|纯音频|动态歌词|歌词版|完整版|原曲|单曲|官方|MV|4K|1080P)",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private readonly CloudHttp _http;
        private readonly CzEngine _engine;

        private string _wbiKey;
        private long _wbiAt;
        private string _buvid3 = "";
        private string _buvid4 = "";
        private JsonNode _profile;
        private readonly object _lock = new();

        private sealed class QrState
        {
            public string Key = "";
            public long At;
        }

        private QrState _qr;

        private sealed class RadioCache
        {
            public long At;
            public JsonArray List = new();
            public int Total;
            public int Filtered;
        }

        private RadioCache _radio = new();

        public string SourceId => "bili";

        public string StatusKey => "bili";

        public SourceB(CzEngine engine)
        {
            _engine = engine;
            // 沿用旧文件名，升级后登录态不用重来
            _http = new CloudHttp(System.IO.Path.Combine(CzPaths.DataDir, "cookies.json"), Referer);
        }

        /* ================= 路由 ================= */

        public async Task<bool> HandleAsync(CzRequest req, string p, CzResponse res)
        {
            if (p == "/api/comments")
            {
                var src = (req.Q("source") ?? "bili").ToLowerInvariant();
                if (src == "nc" || src == "netease" || src == "qq") return false;
                res.SetJson(await CommentsAsync(req.Q("id"), req.QInt("page", 1)));
                return true;
            }

            switch (p)
            {
                case "/api/search":
                    res.SetJson(await SearchAsync(req.Q("keyword") ?? "", req.QInt("page", 1), req.QInt("size", 20), req.Q("order") ?? "totalrank"));
                    return true;

                case "/api/suggest":
                    res.SetJson(await SuggestAsync(req.Q("keyword") ?? ""));
                    return true;

                case "/api/recommend":
                    res.SetJson(await RecommendAsync());
                    return true;

                case "/api/radio":
                    res.SetJson(await RadioAsync(req.Q("refresh") == "1"));
                    return true;

                case "/api/video":
                    res.SetJson(await VideoInfoAsync(req.Q("bvid")));
                    return true;

                case "/api/playurl":
                    res.SetJson(await PlayUrlAsync(req.Q("bvid"), req.Q("cid"), req.QInt("qn", 80)));
                    return true;

                case "/api/mv":
                    res.SetJson(await MvAsync(req, p));
                    return true;

                case "/api/subtitle":
                    res.SetJson(await SubtitlesAsync(req.Q("bvid"), req.Q("cid")));
                    return true;

                case "/api/fav/folders":
                    res.SetJson(await FavFoldersAsync());
                    return true;

                case "/api/fav/songs":
                    res.SetJson(await FavSongsAsync(req.Q("media_id"), req.QInt("page", 1)));
                    return true;

                case "/api/fallback":
                    res.SetJson(await FindByTitleAsync(req.Q("title"), req.Q("artist"), req.QDouble("duration"), req.QInt("want", 3)));
                    return true;

                case "/api/qr/generate":
                    res.SetJson(await QrGenerateAsync());
                    return true;

                case "/api/qr/poll":
                    res.SetJson(await QrPollAsync(req.Q("key")));
                    return true;

                case "/api/logout":
                    res.SetJson(Logout());
                    return true;
            }

            return false;
        }

        /* ================= 登录态 ================= */

        public bool IsLogged()
        {
            var sess = _http.GetCookie("SESSDATA");
            var dede = _http.GetCookie("DedeUserID");
            return !string.IsNullOrEmpty(sess) && !string.IsNullOrEmpty(dede);
        }

        public JsonNode Profile()
        {
            lock (_lock) return _profile?.DeepClone();
        }

        public Task<JsonNode> ProfileAsync(bool force) => GetProfileAsync(force);

        private async Task<JsonNode> GetProfileAsync(bool force = false)
        {
            if (!force)
            {
                lock (_lock) if (_profile != null) return _profile.DeepClone();
            }
            if (!IsLogged())
            {
                lock (_lock) _profile = null;
                return null;
            }

            var r = await BiliAsync("/x/web-interface/nav");
            if (J.Num(r, "code", -1) == 0 && J.At(r, "data") != null)
            {
                var p = new JsonObject
                {
                    ["mid"] = J.Num(r, "data.mid"),
                    ["name"] = J.Str(r, "data.uname"),
                    ["avatar"] = PicUrl(J.Str(r, "data.face")),
                    ["vip"] = J.Num(r, "data.vipStatus") > 0 || J.Num(r, "data.vip.status") > 0
                };
                lock (_lock) _profile = p;
            }
            return Profile();
        }

        private JsonObject Logout()
        {
            _http.Clear();
            lock (_lock) _profile = null;
            return new JsonObject { ["ok"] = true };
        }

        private async Task<JsonObject> QrGenerateAsync()
        {
            var r = await _http.SendAsync(Passport + "/x/passport-login/web/qrcode/generate?source=main-fe-header", absorbCookies: true);
            var key = J.Str(r.Json, "data.qrcode_key");
            var url = J.Str(r.Json, "data.url");
            if (string.IsNullOrEmpty(key) || string.IsNullOrEmpty(url))
                return new JsonObject { ["code"] = -1, ["message"] = "二维码生成失败" };

            _qr = new QrState { Key = key, At = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() };
            return new JsonObject
            {
                ["key"] = key,
                ["png"] = QrCode.DataUrl(url, 240),
                ["url"] = url,
                ["expires"] = 180
            };
        }

        private async Task<JsonObject> QrPollAsync(string key)
        {
            if (string.IsNullOrEmpty(key) || (_qr != null && _qr.Key != key))
                return new JsonObject { ["status"] = "expired", ["message"] = "二维码已失效" };

            var r = await _http.SendAsync(
                Passport + "/x/passport-login/web/qrcode/poll?qrcode_key=" + Uri.EscapeDataString(key),
                absorbCookies: true);
            var code = J.Num(r.Json, "data.code", -1);

            if (code == 86101) return new JsonObject { ["status"] = "waiting", ["message"] = "请用手机 App 扫码" };
            if (code == 86090) return new JsonObject { ["status"] = "scanned", ["message"] = "已扫码，请在手机上确认" };
            if (code == 86038) return new JsonObject { ["status"] = "expired", ["message"] = "二维码已过期，请刷新" };

            if (code == 0)
            {
                var crossUrl = J.Str(r.Json, "data.url");
                if (!IsLogged() && !string.IsNullOrEmpty(crossUrl))
                {
                    // 部分账号的凭证只在跳转响应里下发，主动跟一次
                    try { await _http.SendAsync(crossUrl, absorbCookies: true); } catch { }
                }
                var prof = await GetProfileAsync(true);
                return new JsonObject
                {
                    ["status"] = "ok",
                    ["message"] = "登录成功",
                    ["profile"] = prof?.DeepClone()
                };
            }

            return new JsonObject { ["status"] = "unknown", ["message"] = J.Str(r.Json, "data.message", "未知状态") };
        }

        /* ================= 请求与签名 ================= */

        /// <summary>与 JS encodeURIComponent 对齐：不转义 !'()*~</summary>
        private static string JsEnc(string s)
        {
            var e = Uri.EscapeDataString(s ?? "");
            return e.Replace("%21", "!").Replace("%27", "'").Replace("%28", "(").Replace("%29", ")").Replace("%2A", "*");
        }

        private static string Clean(string s) => Regex.Replace(s ?? "", "[!'()*]", "");

        private async Task InitVisitorAsync()
        {
            if (!string.IsNullOrEmpty(_buvid3)) return;
            try
            {
                var r = await _http.SendAsync(Api + "/x/frontend/finger/spi");
                if (J.Num(r.Json, "code", -1) == 0)
                {
                    _buvid3 = J.Str(r.Json, "data.b_3");
                    _buvid4 = J.Str(r.Json, "data.b_4");
                }
            }
            catch { }
        }

        private async Task<string> MixinKeyAsync()
        {
            if (!string.IsNullOrEmpty(_wbiKey) && DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - _wbiAt < 6 * 3600_000L)
                return _wbiKey;

            try
            {
                var r = await _http.SendAsync(Api + "/x/web-interface/nav");
                var img = J.Str(r.Json, "data.wbi_img.img_url");
                var sub = J.Str(r.Json, "data.wbi_img.sub_url");
                if (string.IsNullOrEmpty(img) || string.IsNullOrEmpty(sub)) throw new Exception("nav 无 wbi_img");

                string FileStem(string u)
                {
                    var last = u.Split('/')[^1];
                    return last.Split('.')[0];
                }

                var raw = FileStem(img) + FileStem(sub);
                var sb = new StringBuilder();
                foreach (var i in MixinOrder) if (i < raw.Length) sb.Append(raw[i]);
                _wbiKey = sb.Length >= 32 ? sb.ToString(0, 32) : sb.ToString();
                _wbiAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                return _wbiKey;
            }
            catch
            {
                _wbiKey = "ea1db124af3c7062474693fa704f4ff8";   // 公开兜底值
                _wbiAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                return _wbiKey;
            }
        }

        private async Task<JsonNode> BiliAsync(string path, JsonObject prms = null, bool wbi = false, int retry = 2)
        {
            await InitVisitorAsync();
            prms ??= new JsonObject();

            if (wbi)
            {
                var key = await MixinKeyAsync();
                prms["wts"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds();

                var pairs = new List<(string key, string value)>();
                foreach (var kv in prms)
                {
                    var k = kv.Key;
                    if (Regex.IsMatch(k, "[!'()*]")) continue;
                    pairs.Add((k, Val(kv.Value)));
                }
                pairs.Sort((a, b) => string.CompareOrdinal(a.Item1, b.Item1));
                var query = string.Join("&", pairs.Select(x => JsEnc(x.Item1) + "=" + JsEnc(Clean(x.Item2))));
                prms["w_rid"] = CzPaths.Md5Hex(query + key);
            }

            var qs = string.Join("&", prms.Select(kv => JsEnc(kv.Key) + "=" + JsEnc(Val(kv.Value))));
            var url = (path.StartsWith("http", StringComparison.Ordinal) ? path : Api + path) + (qs.Length > 0 ? "?" + qs : "");

            var ck = _http.CookieHeader;
            if (!string.IsNullOrEmpty(_buvid3) || !string.IsNullOrEmpty(_buvid4))
            {
                var extra = new List<string>();
                if (!string.IsNullOrEmpty(_buvid3) && _http.GetCookie("buvid3") == null) extra.Add("buvid3=" + _buvid3);
                if (!string.IsNullOrEmpty(_buvid4) && _http.GetCookie("buvid4") == null) extra.Add("buvid4=" + _buvid4);
                if (extra.Count > 0) ck = string.IsNullOrEmpty(ck) ? string.Join("; ", extra) : ck + "; " + string.Join("; ", extra);
            }

            var headers = new Dictionary<string, string> { ["Accept"] = "application/json, text/plain, */*" };
            if (!string.IsNullOrEmpty(ck)) headers["Cookie"] = ck;

            JsonNode data = null;
            for (int attempt = 0; attempt <= retry; attempt++)
            {
                var r = await _http.SendAsync(url, extraHeaders: headers);
                data = r.Json;
                if (r.Status == 200 && !string.IsNullOrEmpty(r.Text) && J.Num(data, "code", 0) != -2) return data ?? new JsonObject();
                if (attempt < retry) await Task.Delay(180 * (attempt + 1));
            }
            return data ?? new JsonObject();
        }

        private static string Val(JsonNode n)
        {
            if (n == null) return "";
            if (n is JsonValue jv)
            {
                if (jv.TryGetValue<string>(out var s)) return s ?? "";
                if (jv.TryGetValue<bool>(out var b)) return b ? "true" : "false";
                if (jv.TryGetValue<int>(out var i)) return i.ToString(CultureInfo.InvariantCulture);
                if (jv.TryGetValue<long>(out var l)) return l.ToString(CultureInfo.InvariantCulture);
                if (jv.TryGetValue<double>(out var d)) return d.ToString(CultureInfo.InvariantCulture);
            }
            return n.ToJsonString().Trim('"');
        }

        /* ================= 数据映射 ================= */

        private static string StripTags(string s)
        {
            if (string.IsNullOrEmpty(s)) return "";
            var t = Regex.Replace(s, "<[^>]*>", "");
            return t.Replace("&amp;", "&").Replace("&quot;", "\"").Replace("&#39;", "'")
                    .Replace("&lt;", "<").Replace("&gt;", ">");
        }

        private static string SecToStr(double sec)
        {
            var s = (long)Math.Max(0, Math.Floor(sec));
            return (s / 60).ToString("00") + ":" + (s % 60).ToString("00");
        }

        private static string PicUrl(string s)
        {
            var u = s ?? "";
            if (u.StartsWith("//", StringComparison.Ordinal)) return "https:" + u;
            if (u.StartsWith("http://", StringComparison.Ordinal)) return "https://" + u.Substring(7);
            return u;
        }

        private static (string s, double sec) ParseDuration(JsonNode v)
        {
            if (v is JsonValue jv && (jv.TryGetValue<double>(out var dnum)))
                return (SecToStr(dnum), dnum);

            var raw = Val(v);
            var m = Regex.Match(raw, @"^(\d+):(\d{1,2})$");
            if (m.Success)
            {
                var sec = int.Parse(m.Groups[1].Value) * 60 + int.Parse(m.Groups[2].Value);
                return (SecToStr(sec), sec);
            }
            return (raw, 0);
        }

        private static JsonObject MapVideo(JsonNode v)
        {
            if (v == null) return null;
            var (durStr, durSec) = ParseDuration(J.At(v, "duration"));
            var o = new JsonObject
            {
                ["id"] = J.Str(v, "bvid"),
                ["bvid"] = J.Str(v, "bvid"),
                ["title"] = StripTags(J.Str(v, "title")),
                ["author"] = StripTags(J.Str(v, "author", J.Str(v, "owner.name"))),
                ["pic"] = PicUrl(J.Str(v, "pic")),
                ["duration"] = durStr,
                ["durationSec"] = (long)durSec,
                ["play"] = J.Num(v, "play", J.Num(v, "stat.view")),
                ["desc"] = Slice(StripTags(J.Str(v, "description", J.Str(v, "desc"))), 160),
                ["cid"] = J.Num(v, "cid"),
                ["tid"] = J.Num(v, "tid", J.Num(v, "typeid")),
                ["tname"] = StripTags(J.Str(v, "tname", J.Str(v, "typename")))
            };
            return o;
        }

        private static string Slice(string s, int n) => s == null ? "" : s.Length <= n ? s : s.Substring(0, n);

        private static (bool ok, int score) MusicVerdict(JsonNode v)
        {
            var tname = J.Str(v, "tname");
            var title = J.Str(v, "title");
            var sec = J.Dbl(v, "durationSec");

            if (tname.Length > 0 && (NonMusicTname.IsMatch(tname) || !MusicTname.IsMatch(tname)))
                return (false, 0);
            if (NonMusicTitle.IsMatch(title)) return (false, 0);
            if (sec > 0 && (sec < 45 || sec > 720)) return (false, 0);

            double score = 0;
            if (MusicTname.IsMatch(tname)) score += 20;
            if (MusicHint.IsMatch(title)) score += 8;
            if (Regex.IsMatch(title, "《[^》]{1,40}》")) score += 6;
            if (sec >= 100 && sec <= 420) score += 8;
            else if (sec > 420) score += 2;
            score += Math.Min(16, Math.Log10(J.Num(v, "play") + 1) * 2.5);
            return (score >= 12, (int)score);
        }

        /* ================= 业务 ================= */

        private async Task<JsonNode> SearchAsync(string keyword, int page, int size, string order)
        {
            page = page < 1 ? 1 : page;
            size = size <= 0 ? 20 : size;

            var r = await BiliAsync("/x/web-interface/wbi/search/type", new JsonObject
            {
                ["search_type"] = "video",
                ["keyword"] = keyword ?? "",
                ["page"] = page,
                ["page_size"] = size,
                ["order"] = order ?? "totalrank"
            }, wbi: true);

            if (J.Num(r, "code", -1) != 0)
                return new JsonObject
                {
                    ["code"] = J.Num(r, "code", -1),
                    ["message"] = J.Str(r, "message", "搜索失败"),
                    ["list"] = new JsonArray(),
                    ["page"] = page,
                    ["more"] = false
                };

            var list = new JsonArray();
            if (J.At(r, "data.result") is JsonArray arr)
                foreach (var v in arr)
                {
                    if (string.IsNullOrEmpty(J.Str(v, "bvid"))) continue;
                    var m = MapVideo(v);
                    if (m != null) list.Add(m);
                }

            return new JsonObject
            {
                ["code"] = 0,
                ["list"] = list,
                ["page"] = page,
                ["more"] = list.Count >= size
            };
        }

        private async Task<JsonNode> LatestMusicAsync()
        {
            var r = await BiliAsync("/x/web-interface/newlist", new JsonObject { ["rid"] = 3, ["pn"] = 1, ["ps"] = 30 });
            var list = new JsonArray();
            if (J.At(r, "data.archives") is JsonArray arr)
                foreach (var v in arr)
                {
                    var m = MapVideo(v);
                    if (m == null || string.IsNullOrEmpty(J.Str(m, "id"))) continue;
                    if (!MusicVerdict(m).ok) continue;
                    list.Add(m);
                    if (list.Count >= 20) break;
                }
            return new JsonObject { ["code"] = 0, ["list"] = list };
        }

        private async Task<JsonNode> RadioAsync(bool force)
        {
            if (!force && _radio.List.Count > 0
                && DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - _radio.At < 5 * 60_000L)
                return new JsonObject
                {
                    ["code"] = 0,
                    ["list"] = _radio.List.DeepClone(),
                    ["total"] = _radio.Total,
                    ["filtered"] = _radio.Filtered,
                    ["cached"] = true
                };

            var tasks = new[]
            {
                BiliAsync("/x/web-interface/ranking/v2", new JsonObject { ["rid"] = 3, ["type"] = "all" }),
                BiliAsync("/x/web-interface/newlist", new JsonObject { ["rid"] = 3, ["pn"] = 1, ["ps"] = 30 }),
                BiliAsync("/x/web-interface/dynamic/region", new JsonObject { ["rid"] = 3, ["pn"] = 1, ["ps"] = 30 })
            };
            await Task.WhenAll(tasks);

            var raw = new List<JsonNode>();
            foreach (var t in tasks)
            {
                if (J.At(t.Result, "data.list") is JsonArray a1) foreach (var x in a1) raw.Add(x);
                if (J.At(t.Result, "data.archives") is JsonArray a2) foreach (var x in a2) raw.Add(x);
            }

            var seen = new HashSet<string>();
            var scored = new List<(JsonObject item, int score)>();
            foreach (var v in raw)
            {
                var bvid = J.Str(v, "bvid");
                if (string.IsNullOrEmpty(bvid) || !seen.Add(bvid)) continue;
                var item = MapVideo(v);
                if (item == null || string.IsNullOrEmpty(J.Str(item, "title"))) continue;
                var (ok, score) = MusicVerdict(item);
                if (!ok) continue;
                scored.Add((item, score));
            }

            var sorted = scored.OrderByDescending(x => x.score).Take(40).Select(x => x.item).ToList();
            var list = new JsonArray();
            foreach (var s in sorted) list.Add(s.DeepClone());

            if (list.Count > 0)
                _radio = new RadioCache { At = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), List = list, Total = raw.Count, Filtered = raw.Count - list.Count };

            return new JsonObject
            {
                ["code"] = 0,
                ["list"] = list,
                ["filtered"] = raw.Count - list.Count,
                ["total"] = raw.Count
            };
        }

        private async Task<JsonNode> RecommendAsync()
        {
            var rankTask = BiliAsync("/x/web-interface/ranking/v2", new JsonObject { ["rid"] = 3, ["type"] = "all" });
            var latestTask = LatestMusicAsync();
            var radioTask = RadioAsync(false);
            await Task.WhenAll(rankTask, latestTask, radioTask);

            var rankList = new JsonArray();
            if (J.At(rankTask.Result, "data.list") is JsonArray rl)
                foreach (var v in rl)
                {
                    var m = MapVideo(v);
                    if (m == null || string.IsNullOrEmpty(J.Str(m, "id"))) continue;
                    if (!MusicVerdict(m).ok) continue;
                    rankList.Add(m);
                }

            var newList = new JsonArray();
            if (J.At(latestTask.Result, "list") is JsonArray nl)
                foreach (var v in nl.Take(20)) newList.Add(v?.DeepClone());

            var popular = new JsonArray();
            if (J.At(radioTask.Result, "list") is JsonArray pl && pl.Count > 0)
                foreach (var v in pl.Take(20)) popular.Add(v?.DeepClone());
            else
                foreach (var v in rankList.Take(20)) popular.Add(v?.DeepClone());

            return new JsonObject
            {
                ["rank"] = rankList,
                ["newlist"] = newList,
                ["popular"] = popular
            };
        }

        private async Task<JsonNode> SuggestAsync(string keyword)
        {
            var kw = (keyword ?? "").Trim();
            if (kw.Length == 0) return new JsonObject { ["code"] = 0, ["list"] = new JsonArray() };

            var r = await SearchAsync(kw, 1, 20, "totalrank");
            var list = new JsonArray();
            if (J.Num(r, "code", -1) != 0)
                return new JsonObject { ["code"] = J.Num(r, "code", -1), ["message"] = "联想失败", ["list"] = list };

            if (J.At(r, "list") is JsonArray arr)
                foreach (var v in arr)
                {
                    var title = J.Str(v, "title");
                    if (NonMusicTitle.IsMatch(title)) continue;
                    var sec = J.Dbl(v, "durationSec");
                    if (sec > 0 && (sec < 45 || sec > 720)) continue;
                    if (!MusicVerdict(v).ok) continue;
                    list.Add(v?.DeepClone());
                    if (list.Count >= 6) break;
                }

            return new JsonObject { ["code"] = 0, ["list"] = list };
        }

        private async Task<JsonNode> VideoInfoAsync(string bvid)
        {
            var r = await BiliAsync("/x/web-interface/view", new JsonObject { ["bvid"] = bvid ?? "" });
            if (J.Num(r, "code", -1) != 0 || J.At(r, "data") == null)
                return new JsonObject { ["code"] = J.Num(r, "code", -1), ["message"] = J.Str(r, "message", "视频信息获取失败") };

            var d = J.At(r, "data");
            var pages = new JsonArray();
            if (J.At(d, "pages") is JsonArray ps)
                foreach (var p in ps)
                    pages.Add(new JsonObject
                    {
                        ["page"] = J.Num(p, "page"),
                        ["cid"] = J.Num(p, "cid"),
                        ["part"] = J.Str(p, "part"),
                        ["duration"] = SecToStr(J.Dbl(p, "duration"))
                    });

            return new JsonObject
            {
                ["code"] = 0,
                ["bvid"] = J.Str(d, "bvid"),
                ["aid"] = J.Num(d, "aid"),
                ["title"] = J.Str(d, "title"),
                ["author"] = J.Str(d, "owner.name"),
                ["pic"] = PicUrl(J.Str(d, "pic")),
                ["duration"] = SecToStr(J.Dbl(d, "duration")),
                ["durationSec"] = J.Num(d, "duration"),
                ["desc"] = Slice(StripTags(J.Str(d, "desc")), 200),
                ["cid"] = J.Num(d, "cid"),
                ["pages"] = pages
            };
        }

        private async Task<JsonNode> PlayUrlAsync(string bvid, string cid, int qn)
        {
            var prms = new JsonObject
            {
                ["bvid"] = bvid ?? "",
                ["cid"] = string.IsNullOrEmpty(cid) || cid == "0" ? "0" : cid,
                ["qn"] = qn <= 0 ? 80 : qn,
                ["fnver"] = 0,
                ["fourk"] = 1,
                ["fnval"] = 16
            };
            var r = await BiliAsync("/x/player/playurl", prms);
            var d = J.At(r, "data");

            var hasDashAudio = J.At(d, "dash.audio") is JsonArray da && da.Count > 0;
            var hasDurl = J.At(d, "durl") is JsonArray du && du.Count > 0;

            if (!hasDashAudio && !hasDurl)
            {
                prms["fnval"] = 4048;
                r = await BiliAsync("/x/player/playurl", prms);
                d = J.At(r, "data");
            }

            if (J.Num(r, "code", -1) != 0)
                return new JsonObject
                {
                    ["code"] = J.Num(r, "code", -1),
                    ["message"] = J.Str(r, "message", "音源解析失败") + (IsLogged() ? "" : "（未登录可能受限）")
                };

            string url = "";
            double bandwidth = 0;
            var desc = "";

            if (J.At(d, "dash.audio") is JsonArray audios && audios.Count > 0)
            {
                JsonNode best = null;
                double bestBw = -1;
                foreach (var a in audios)
                {
                    var bw = J.Dbl(a, "bandwidth");
                    if (bw > bestBw) { bestBw = bw; best = a; }
                }
                url = J.Str(best, "baseUrl");
                if (string.IsNullOrEmpty(url)) url = J.Str(best, "base_url");
                if (string.IsNullOrEmpty(url) && J.At(best, "backupUrl") is JsonArray bu && bu.Count > 0)
                {
                    var first = bu[0];
                    url = first is JsonValue fv && fv.TryGetValue<string>(out var fs) ? fs : J.Str(new JsonObject { ["u"] = first?.DeepClone() }, "u");
                }
                bandwidth = bestBw > 0 ? bestBw : 0;
                desc = Math.Round(bandwidth / 1000).ToString(CultureInfo.InvariantCulture) + " kbps";
            }
            else if (J.At(d, "durl") is JsonArray durls && durls.Count > 0)
            {
                url = J.Str(durls[0], "url");
                desc = "视频音轨";
            }

            if (string.IsNullOrEmpty(url))
                return new JsonObject { ["code"] = -2, ["message"] = "该视频没有可用音频流（可能需登录/会员或地区限制）" };

            var id = _engine.Tokens.AddAudio(url, Referer);
            return new JsonObject
            {
                ["code"] = 0,
                ["id"] = id,
                ["src"] = "/audio/" + id,
                ["quality"] = desc,
                ["bandwidth"] = (long)bandwidth,
                ["logged"] = IsLogged()
            };
        }

        private async Task<JsonNode> SubtitlesAsync(string bvid, string cid)
        {
            var r = await BiliAsync("/x/player/v2", new JsonObject { ["bvid"] = bvid ?? "", ["cid"] = cid ?? "" });
            var d = J.At(r, "data.data") ?? J.At(r, "data");
            var lines = new JsonArray();

            JsonNode sub = null;
            if (J.At(d, "subtitle.subtitles") is JsonArray subs)
            {
                foreach (var s in subs)
                {
                    var lan = J.Str(s, "lan");
                    if (Regex.IsMatch(lan, "zh-CN|zh-Hans|中文", RegexOptions.IgnoreCase)) { sub = s; break; }
                }
                if (sub == null && subs.Count > 0) sub = subs[0];
            }
            sub ??= J.At(d, "subtitle.ai_subtitle");

            var url = J.Str(sub, "subtitle_url");
            if (string.IsNullOrEmpty(url)) return new JsonObject { ["code"] = 0, ["lines"] = lines, ["lan"] = "" };
            if (url.StartsWith("//", StringComparison.Ordinal)) url = "https:" + url;

            try
            {
                var resp = await _http.SendAsync(url, extraHeaders: new Dictionary<string, string> { ["Referer"] = Referer });
                var body = J.At(resp.Json, "body") as JsonArray;
                if (body != null)
                    foreach (var b in body)
                    {
                        var text = Regex.Replace(J.Str(b, "content"), "<[^>]*>", "");
                        if (string.IsNullOrEmpty(text)) continue;
                        lines.Add(new JsonObject { ["t"] = J.Dbl(b, "from"), ["text"] = text });
                    }
                return new JsonObject
                {
                    ["code"] = 0,
                    ["lan"] = J.Str(sub, "lan_doc", J.Str(sub, "lan")),
                    ["lines"] = lines
                };
            }
            catch
            {
                return new JsonObject { ["code"] = 0, ["lines"] = lines, ["lan"] = "", ["message"] = "字幕读取失败" };
            }
        }

        private async Task<JsonNode> FavFoldersAsync()
        {
            if (!IsLogged()) return new JsonObject { ["code"] = -1, ["message"] = "请先登录" };
            var mid = _http.GetCookie("DedeUserID") ?? "";
            var r = await BiliAsync("/x/v3/fav/folder/created/list-all", new JsonObject { ["up_mid"] = mid, ["jsonp"] = "jsonp" });
            if (J.Num(r, "code", -1) != 0)
                return new JsonObject { ["code"] = J.Num(r, "code", -1), ["message"] = J.Str(r, "message", "收藏夹读取失败") };

            var list = new JsonArray();
            if (J.At(r, "data.list") is JsonArray arr)
                foreach (var f in arr)
                    list.Add(new JsonObject
                    {
                        ["id"] = J.Num(f, "id"),
                        ["name"] = J.Str(f, "title"),
                        ["count"] = J.Num(f, "media_count"),
                        ["cover"] = PicUrl(J.Str(f, "cover"))
                    });
            return new JsonObject { ["code"] = 0, ["list"] = list };
        }

        private async Task<JsonNode> FavSongsAsync(string mediaId, int page)
        {
            if (!IsLogged()) return new JsonObject { ["code"] = -1, ["message"] = "请先登录" };
            var r = await BiliAsync("/x/v3/fav/resource/list", new JsonObject
            {
                ["media_id"] = mediaId ?? "",
                ["pn"] = page < 1 ? 1 : page,
                ["ps"] = 20,
                ["platform"] = "web"
            });
            if (J.Num(r, "code", -1) != 0)
                return new JsonObject { ["code"] = J.Num(r, "code", -1), ["message"] = J.Str(r, "message", "收藏夹内容读取失败") };

            var list = new JsonArray();
            if (J.At(r, "data.medias") is JsonArray arr)
                foreach (var m in arr)
                {
                    if (string.IsNullOrEmpty(J.Str(m, "bvid"))) continue;
                    list.Add(new JsonObject
                    {
                        ["id"] = J.Str(m, "bvid"),
                        ["bvid"] = J.Str(m, "bvid"),
                        ["title"] = StripTags(J.Str(m, "title")),
                        ["author"] = StripTags(J.Str(m, "owner.name")),
                        ["pic"] = PicUrl(J.Str(m, "cover")),
                        ["duration"] = SecToStr(J.Dbl(m, "duration")),
                        ["durationSec"] = J.Num(m, "duration")
                    });
                }

            return new JsonObject
            {
                ["code"] = 0,
                ["list"] = list,
                ["hasMore"] = J.Bool(r, "data.has_more")
            };
        }

        private async Task<JsonNode> CommentsAsync(string bvid, int page)
        {
            var info = await VideoInfoAsync(bvid);
            if (J.Num(info, "code", -1) != 0 || J.Num(info, "aid") == 0)
                return new JsonObject
                {
                    ["code"] = J.Num(info, "code", -1),
                    ["message"] = J.Str(info, "message", "视频信息读取失败"),
                    ["list"] = new JsonArray()
                };

            var r = await BiliAsync("/x/v2/reply", new JsonObject
            {
                ["oid"] = J.Num(info, "aid"),
                ["type"] = 1,
                ["ps"] = 20,
                ["pn"] = page < 1 ? 1 : page,
                ["sort"] = 2,
                ["nohot"] = 0
            });

            if (J.Num(r, "code", -1) != 0)
                return new JsonObject
                {
                    ["code"] = J.Num(r, "code", -1),
                    ["message"] = J.Str(r, "message", "评论读取失败（可能是充电专属/已关闭评论区）"),
                    ["list"] = new JsonArray()
                };

            var d = J.At(r, "data") ?? new JsonObject();

            JsonObject MapOne(JsonNode c)
            {
                var replies = new JsonArray();
                if (J.At(c, "replies") is JsonArray reps)
                    foreach (var x in reps.Where(x => !string.IsNullOrEmpty(J.Str(x, "content.message"))).Take(3))
                        replies.Add(new JsonObject
                        {
                            ["user"] = StripTags(J.Str(x, "member.uname")),
                            ["text"] = Regex.Replace(StripTags(J.Str(x, "content.message")), @"\[[^\]]{1,8}\]", "").Trim()
                        });

                return new JsonObject
                {
                    ["id"] = J.Str(c, "rpid"),
                    ["user"] = StripTags(J.Str(c, "member.uname", J.Str(c, "member.name", "用户"))),
                    ["avatar"] = PicUrl(J.Str(c, "member.avatar")),
                    ["text"] = Regex.Replace(StripTags(J.Str(c, "content.message", J.Str(c, "content.jump_url"))), @"\[[^\]]{1,8}\]", "").Trim(),
                    ["like"] = J.Num(c, "like"),
                    ["time"] = FmtDate(J.Dbl(c, "ctime")),
                    ["replies"] = replies
                };
            }

            var list = new JsonArray();
            var seen = new HashSet<string>();

            if (page == 1 && J.At(d, "hots") is JsonArray hots)
                foreach (var c in hots)
                {
                    var o = MapOne(c);
                    o["hot"] = 1;
                    seen.Add(J.Str(c, "rpid"));
                    list.Add(o);
                }

            if (J.At(d, "replies") is JsonArray repliesArr)
                foreach (var c in repliesArr)
                {
                    var rid = J.Str(c, "rpid");
                    if (!seen.Add(rid)) continue;
                    list.Add(MapOne(c));
                }

            var total = J.Num(d, "page.acount", list.Count);
            return new JsonObject
            {
                ["code"] = 0,
                ["list"] = list,
                ["total"] = total,
                ["page"] = page,
                ["more"] = list.Count >= 20 && list.Count < total
            };
        }

        private static string FmtDate(double sec)
        {
            if (sec <= 0) return "";
            return DateTimeOffset.FromUnixTimeSeconds((long)sec).LocalDateTime.ToString("yyyy-MM-dd");
        }

        /* ================= 换源：按歌名在视频站找替代音源 ================= */

        private static string NormText(string s)
        {
            var t = (s ?? "").ToLowerInvariant();
            t = Regex.Replace(t, @"[\s\u3000]+", "");
            return Regex.Replace(t, "[【】\\[\\]（）()《》\"'、,，.。!！?？~～\\-—_/\\\\|:：;；*#@&+]", "");
        }

        private static (int score, string why) FallbackScore(JsonNode v, string title, string artist, double durSec)
        {
            var t = J.Str(v, "title");
            if (t.Length == 0) return (-999, "no-title");
            if (FallbackBlock.IsMatch(t)) return (-999, "blocked");

            var sec = J.Dbl(v, "durationSec");
            if (sec > 0 && (sec < 40 || sec > 720)) return (-999, "duration");

            var nt = NormText(t);
            var nTitle = NormText(title);
            var nArtist = NormText(artist);
            double score = 0;

            var books = Regex.Matches(t, "《([^》]{1,50})》")
                .Select(m => NormText(m.Groups[1].Value)).ToList();
            var bookExact = nTitle.Length > 0 && books.Any(b => b == nTitle);
            var bookContains = nTitle.Length > 0 && books.Any(b => b.Contains(nTitle) || nTitle.Contains(b));

            if (bookExact) score += 70;
            else if (bookContains) score += 55;
            else if (nTitle.Length > 0 && nt.Contains(nTitle)) score += 40;
            else return (-999, "title-miss");

            if (nArtist.Length >= 2 && nt.Contains(nArtist)) score += 30;

            if (sec > 0 && durSec > 0)
            {
                var diff = Math.Abs(sec - durSec);
                if (diff <= 3) score += 40;
                else if (diff <= 8) score += 28;
                else if (diff <= 15) score += 16;
                else if (diff <= 30) score += 6;
                else if (diff > 60) score -= 25;
            }
            else if (sec >= 90 && sec <= 420) score += 10;

            if (FallbackGood.IsMatch(t)) score += 12;
            score += Math.Min(20, Math.Log10(J.Num(v, "play") + 1) * 3);

            return ((int)score, "ok");
        }

        private async Task<JsonNode> FindByTitleAsync(string title, string artist, double durSec, int want)
        {
            var clean = (title ?? "").Trim();
            if (clean.Length == 0) return new JsonObject { ["code"] = -1, ["message"] = "缺少歌名", ["list"] = new JsonArray() };

            var queries = new List<string>();
            var a = (artist ?? "").Trim();
            if (a.Length >= 2) queries.Add(clean + " " + a);
            queries.Add(clean);

            var tasks = queries.Select(q => SearchAsync(q, 1, 30, "totalrank")).ToArray();
            await Task.WhenAll(tasks);

            var seen = new HashSet<string>();
            var pool = new List<JsonObject>();
            foreach (var task in tasks)
            {
                if (J.At(task.Result, "list") is not JsonArray arr) continue;
                foreach (var v in arr)
                {
                    var id = J.Str(v, "id");
                    if (string.IsNullOrEmpty(id) || !seen.Add(id)) continue;
                    if (v is JsonObject o) pool.Add(o);
                }
            }

            if (pool.Count == 0) return new JsonObject { ["code"] = 0, ["list"] = new JsonArray(), ["total"] = 0 };

            var scored = new List<(JsonObject v, int score)>();
            foreach (var v in pool)
            {
                var (score, _) = FallbackScore(v, clean, a, durSec);
                if (score > 0) scored.Add((v, score));
            }
            scored.Sort((x, y) => y.score.CompareTo(x.score));

            var list = new JsonArray();
            foreach (var s in scored.Take(want <= 0 ? 3 : want))
            {
                var o = s.v.DeepClone() as JsonObject;
                if (o == null) continue;
                o["_score"] = s.score;
                o["_why"] = "ok";
                list.Add(o);
            }

            return new JsonObject
            {
                ["code"] = 0,
                ["list"] = list,
                ["total"] = scored.Count,
                ["query"] = string.Join(" / ", queries)
            };
        }

        /* ================= MV ================= */

        private async Task<JsonNode> MvAsync(CzRequest req, string p)
        {
            var src = (req.Q("source") ?? "bili").ToLowerInvariant();
            if (src == "qq" || src == "nc" || src == "netease")
                return NotAvailable(src, "该音源 MV 暂未接入");

            var bvid = Regex.Replace(req.Q("id") ?? "", "^bili-", "");
            if (string.IsNullOrWhiteSpace(bvid)) return NotAvailable(src, "缺少视频标识");

            var info = await VideoInfoAsync(bvid);
            if (J.Num(info, "code", -1) != 0) return NotAvailable(src, J.Str(info, "message", "视频信息读取失败"));

            var cid = req.Q("cid");
            if (string.IsNullOrEmpty(cid) || cid == "0")
                cid = J.Num(info, "cid").ToString(CultureInfo.InvariantCulture);

            // fnval=1 只给 durl（音视频复用 mp4），对 <video> 最省事；拿不到再退回 dash
            JsonNode d = null;
            foreach (var fnval in new[] { 1, 4048, 16 })
            {
                var r = await BiliAsync("/x/player/playurl", new JsonObject
                {
                    ["bvid"] = bvid,
                    ["cid"] = cid,
                    ["qn"] = 80,
                    ["fnver"] = 0,
                    ["fourk"] = 1,
                    ["fnval"] = fnval
                });
                if (J.Num(r, "code", -1) == 0 && J.At(r, "data") != null) { d = J.At(r, "data"); break; }
            }
            if (d == null) return NotAvailable(src, "视频流解析失败");

            var qualities = new List<(string key, string name, string url)>();

            if (J.At(d, "durl") is JsonArray durls)
            {
                var withUrl = durls.Where(x => !string.IsNullOrEmpty(J.Str(x, "url")))
                    .OrderByDescending(x => J.Num(x, "size")).ToList();
                if (withUrl.Count > 0)
                {
                    var q = (int)J.Num(d, "quality", 80);
                    var name = QnName.TryGetValue(q, out var n) ? n : "画质 " + q;
                    qualities.Add(("qn" + q, name, J.Str(withUrl[0], "url")));
                }
            }

            if (qualities.Count == 0 && J.At(d, "dash.video") is JsonArray vids && vids.Count > 0)
            {
                var seen = new HashSet<string>();
                foreach (var v in vids.OrderByDescending(v => J.Num(v, "id")))
                {
                    var id = (int)J.Num(v, "id");
                    var key = "q" + id;
                    if (!seen.Add(key)) continue;
                    var url = J.Str(v, "baseUrl");
                    if (string.IsNullOrEmpty(url)) url = J.Str(v, "base_url");
                    if (string.IsNullOrEmpty(url) && J.At(v, "backupUrl") is JsonArray bu && bu.Count > 0)
                        url = Val(bu[0]);
                    if (string.IsNullOrEmpty(url)) continue;
                    qualities.Add((key, QnName.TryGetValue(id, out var nm) ? nm : id + "P", url));
                }
            }

            if (qualities.Count == 0) return NotAvailable(src, "这个视频没有可播放的画质（可能需登录或大会员）");

            var want = req.Q("q") ?? "";
            var pick = qualities.FirstOrDefault(x => x.key == want);
            if (pick.url == null) pick = qualities[0];

            var local = "/video/" + _engine.Tokens.AddVideo(pick.url, Referer, "video/mp4");

            var qArr = new JsonArray();
            foreach (var (key, name, url) in qualities)
            {
                var localUrl = key == qualities[0].key && string.IsNullOrEmpty(want)
                    ? local
                    : "/api/mv?source=bili&id=" + Uri.EscapeDataString(req.Q("id") ?? "")
                      + (string.IsNullOrEmpty(req.Q("cid")) ? "" : "&cid=" + req.Q("cid"))
                      + "&q=" + Uri.EscapeDataString(key);
                qArr.Add(new JsonObject { ["key"] = key, ["name"] = name, ["url"] = localUrl });
            }

            return new JsonObject
            {
                ["code"] = 0,
                ["available"] = true,
                ["source"] = "bili",
                ["kind"] = "原生视频",
                ["url"] = local,
                ["cover"] = J.Str(info, "pic"),
                ["title"] = J.Str(info, "title"),
                ["author"] = J.Str(info, "author"),
                ["duration"] = J.Num(info, "durationSec"),
                ["qualities"] = qArr
            };
        }

        private static JsonNode NotAvailable(string src, string message) => new JsonObject
        {
            ["code"] = 0,
            ["available"] = false,
            ["message"] = message,
            ["source"] = src
        };
    }
}

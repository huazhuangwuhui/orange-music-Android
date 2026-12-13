using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.Json.Nodes;
using System.Threading;
using System.Threading.Tasks;

namespace OrangeJuiceMusic.Engine.Sources
{
    internal sealed class CloudResponse
    {
        public int Status;
        public string Text = "";
        public JsonNode Json;
        public List<string> SetCookies = new();
        public string Location;
    }

    /// <summary>
    /// 云端音源 HTTP 客户端：等价于旧引擎的 request()。
    ///
    /// 两个必须保持一致的语义（否则接口会静默失败）：
    ///   1. 不自动跟随 302 —— 登录跳转里的凭证要靠读 Location 自己取
    ///   2. 不自动管理 Cookie —— 登录态由自己的 Cookie 罐控制，才能落盘/清除
    /// </summary>
    internal sealed class CloudHttp : IDisposable
    {
        private static readonly HttpClient Client = CreateClient();

        private readonly Dictionary<string, string> _cookies = new(StringComparer.Ordinal);
        private readonly object _lock = new();
        private readonly string _cookieFile;
        private readonly string _defaultReferer;

        public CloudHttp(string cookieFile, string defaultReferer)
        {
            _cookieFile = cookieFile;
            _defaultReferer = defaultReferer;
            LoadCookies();
        }

        private static HttpClient CreateClient()
        {
            var handler = new SocketsHttpHandler
            {
                AllowAutoRedirect = false,      // 语义 1
                UseCookies = false,             // 语义 2
                AutomaticDecompression = DecompressionMethods.All,
                ConnectTimeout = TimeSpan.FromSeconds(12),
                PooledConnectionLifetime = TimeSpan.FromMinutes(5),

                // 本机系统代理会间歇性丢包（表现为 200 + 空响应 / 假 502）。
                // 旧引擎走 Node 时不受影响，因为 Node 默认不读系统代理 —— 这里对齐直连。
                UseProxy = false
            };
            var c = new HttpClient(handler) { Timeout = TimeSpan.FromSeconds(25) };
            return c;
        }

        /* ---------------- Cookie 罐 ---------------- */

        public string CookieHeader
        {
            get
            {
                lock (_lock)
                {
                    if (_cookies.Count == 0) return "";
                    var sb = new StringBuilder();
                    foreach (var kv in _cookies)
                    {
                        if (sb.Length > 0) sb.Append("; ");
                        sb.Append(kv.Key).Append('=').Append(kv.Value);
                    }
                    return sb.ToString();
                }
            }
        }

        public string GetCookie(string name)
        {
            lock (_lock) return _cookies.TryGetValue(name, out var v) ? v : null;
        }

        public void SetCookie(string name, string value)
        {
            if (string.IsNullOrWhiteSpace(name) || value == null) return;
            name = name.Trim();
            if (name.Length == 0 || value.Trim().Length == 0) return;
            lock (_lock) _cookies[name] = value.Trim();
        }

        public Dictionary<string, string> Snapshot()
        {
            lock (_lock) return new Dictionary<string, string>(_cookies);
        }

        public void Clear()
        {
            lock (_lock) _cookies.Clear();
            try { if (File.Exists(_cookieFile)) File.Delete(_cookieFile); } catch { }
        }

        public void Save()
        {
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(_cookieFile)!);
                var o = new JsonObject();
                lock (_lock) foreach (var kv in _cookies) o[kv.Key] = kv.Value;
                File.WriteAllText(_cookieFile, o.ToJsonString(), new UTF8Encoding(false));
            }
            catch { }
        }

        private void LoadCookies()
        {
            try
            {
                if (!File.Exists(_cookieFile)) return;
                var node = Json.Parse(File.ReadAllText(_cookieFile));
                if (node is not JsonObject o) return;
                lock (_lock)
                {
                    foreach (var kv in o)
                    {
                        var v = kv.Value?.ToString();
                        if (!string.IsNullOrEmpty(v)) _cookies[kv.Key] = v;
                    }
                }
            }
            catch { }
        }

        /// <summary>从 Set-Cookie 响应头与 Location 里吸收凭证（等价于旧引擎的 setCookies）</summary>
        public void AbsorbCookies(CloudResponse r, string extraText = null)
        {
            var changed = false;
            foreach (var line in r.SetCookies)
            {
                var pair = line.Split(';')[0];
                int i = pair.IndexOf('=');
                if (i > 0)
                {
                    SetCookie(pair.Substring(0, i), pair.Substring(i + 1));
                    changed = true;
                }
            }
            if (!string.IsNullOrEmpty(extraText))
            {
                foreach (var k in new[] { "MUSIC_U", "MUSIC_R_T", "MUSIC_A", "__csrf" })
                {
                    var v = FindParam(extraText, k);
                    if (!string.IsNullOrEmpty(v)) { SetCookie(k, v); changed = true; }
                }
            }
            if (!string.IsNullOrEmpty(r.Location))
            {
                foreach (var k in new[] { "MUSIC_U", "MUSIC_R_T", "MUSIC_A", "__csrf" })
                {
                    var v = FindParam(r.Location, k);
                    if (!string.IsNullOrEmpty(v)) { SetCookie(k, v); changed = true; }
                }
            }
            if (changed) Save();
        }

        private static string FindParam(string text, string key)
        {
            // 匹配 key=value，value 截止到 & # ; , 或空白
            int from = 0;
            while (true)
            {
                int i = text.IndexOf(key + "=", from, StringComparison.Ordinal);
                if (i < 0) return null;
                int start = i + key.Length + 1;
                int end = start;
                while (end < text.Length && "&#;, \t\r\n\"'".IndexOf(text[end]) < 0) end++;
                if (end > start) return Uri.UnescapeDataString(text.Substring(start, end - start));
                from = start;
            }
        }

        /* ---------------- 请求 ---------------- */

        public async Task<CloudResponse> SendAsync(
            string url,
            string method = "GET",
            string formBody = null,
            IDictionary<string, string> extraHeaders = null,
            bool absorbCookies = false)
        {
            var req = new HttpRequestMessage(new HttpMethod(method ?? "GET"), url);
            req.Headers.TryAddWithoutValidation("User-Agent", CzPaths.Ua);
            if (!string.IsNullOrEmpty(_defaultReferer))
                req.Headers.TryAddWithoutValidation("Referer", _defaultReferer);

            var ck = CookieHeader;
            if (ck.Length > 0) req.Headers.TryAddWithoutValidation("Cookie", ck);

            if (extraHeaders != null)
                foreach (var kv in extraHeaders)
                    req.Headers.TryAddWithoutValidation(kv.Key, kv.Value);

            if (formBody != null)
                req.Content = new StringContent(formBody, Encoding.UTF8, "application/x-www-form-urlencoded");

            var res = new CloudResponse();
            for (int attempt = 0; ; attempt++)
            {
                try
                {
                    using var r = await Client.SendAsync(req, HttpCompletionOption.ResponseContentRead).ConfigureAwait(false);
                    res.Status = (int)r.StatusCode;
                    res.Text = await r.Content.ReadAsStringAsync().ConfigureAwait(false);
                    res.SetCookies.Clear();
                    if (r.Headers.TryGetValues("Set-Cookie", out var sc)) res.SetCookies.AddRange(sc);
                    res.Location = r.Headers.Location?.ToString();
                    res.Json = ParseOrError(res.Text);
                }
                catch (Exception ex)
                {
                    res.Status = 0;
                    res.Text = "";
                    res.Json = new JsonObject { ["code"] = -1, ["message"] = ErrorText(ex) };
                }

                // 网络抖动时对方会返回 200 + 空体。GET 直接重放即可；
                // POST 的签名重放会更容易被判为空，交给上层重新签名重试。
                bool empty = res.Status == 200 && string.IsNullOrEmpty(res.Text);
                int maxRetry = (method == "GET" || method == null) ? 3 : 0;
                if (!empty || attempt >= maxRetry)
                {
                    if (empty && attempt >= maxRetry)
                        res.Json = new JsonObject { ["code"] = -2, ["message"] = "响应为空", ["empty"] = true };
                    break;
                }
                await Task.Delay(300 * (attempt + 1)).ConfigureAwait(false);
                req = CloneRequest(req);
            }

            if (absorbCookies) AbsorbCookies(res, res.Json?["cookie"]?.ToString() ?? res.Json?["cookies"]?.ToString());
            return res;
        }

        private static HttpRequestMessage CloneRequest(HttpRequestMessage src)
        {
            var req = new HttpRequestMessage(src.Method, src.RequestUri);
            foreach (var h in src.Headers) req.Headers.TryAddWithoutValidation(h.Key, h.Value);
            if (src.Content != null)
            {
                var body = src.Content.ReadAsStringAsync().GetAwaiter().GetResult();
                req.Content = new StringContent(body, Encoding.UTF8, "application/x-www-form-urlencoded");
            }
            return req;
        }

        private static string ErrorText(Exception ex)
        {
            var t = ex.GetBaseException();
            if (t is TaskCanceledException) return "请求超时（网络不通或对方无响应）";
            if (t is HttpRequestException hre) return "网络错误：" + hre.Message;
            return t.Message;
        }

        internal static JsonNode ParseOrError(string text)
        {
            if (string.IsNullOrWhiteSpace(text)) return new JsonObject { ["code"] = -1, ["message"] = "响应为空" };
            try
            {
                // ⚠️ 不能用 JsonNode.Parse：对方某些接口（榜单）在同一对象里返回重复键，
                //    JsonNode 会直接抛 "An item with the same key has already been added"。
                //    这里用 JsonDocument 宽松解析，再自行转成 JsonNode（重复键后者覆盖前者）。
                using var doc = System.Text.Json.JsonDocument.Parse(text, new System.Text.Json.JsonDocumentOptions
                {
                    AllowTrailingCommas = true,
                    CommentHandling = System.Text.Json.JsonCommentHandling.Skip,
                    MaxDepth = 128
                });
                return FromElement(doc.RootElement);
            }
            catch
            {
                var head = text.Length > 120 ? text.Substring(0, 120) : text;
                return new JsonObject { ["code"] = -1, ["message"] = "响应不是 JSON", ["raw"] = head };
            }
        }

        /// <summary>
        /// 宽松 JSON 解析：对方某些接口（榜单）在同一对象里返回重复键，
        /// JsonNode.Parse 会直接抛异常，这里用 JsonDocument 解析后自行转换（后者覆盖前者）。
        /// 两个源共用同一份逻辑，保证错误表现一致。
        /// </summary>
        public static JsonNode ParseJson(string text) => ParseOrError(text);

        private static JsonNode FromElement(System.Text.Json.JsonElement e)
        {
            switch (e.ValueKind)
            {
                case System.Text.Json.JsonValueKind.Object:
                {
                    var o = new JsonObject();
                    foreach (var p in e.EnumerateObject()) o[p.Name] = FromElement(p.Value);
                    return o;
                }
                case System.Text.Json.JsonValueKind.Array:
                {
                    var a = new JsonArray();
                    foreach (var x in e.EnumerateArray()) a.Add(FromElement(x));
                    return a;
                }
                case System.Text.Json.JsonValueKind.String:
                    return JsonValue.Create(e.GetString());
                case System.Text.Json.JsonValueKind.Number:
                    if (e.TryGetInt64(out var l)) return JsonValue.Create(l);
                    if (e.TryGetDouble(out var d)) return JsonValue.Create(d);
                    return JsonValue.Create(e.GetRawText());
                case System.Text.Json.JsonValueKind.True:
                    return JsonValue.Create(true);
                case System.Text.Json.JsonValueKind.False:
                    return JsonValue.Create(false);
                default:
                    return null;
            }
        }

        public void Dispose() { }
    }

    /// <summary>JSON 取值小工具（旧引擎里满是可选链，这里给等价的安全取值）</summary>
    internal static class J
    {
        /// <summary>按 "a.b.0.c" 取节点：既支持对象键，也支持数组下标（JS 的可选链等价物）</summary>
        public static JsonNode At(JsonNode node, string path)
        {
            if (node == null || string.IsNullOrEmpty(path)) return node;
            var cur = node;
            foreach (var seg in path.Split('.'))
            {
                if (cur == null) return null;
                try
                {
                    if (cur is JsonObject o) cur = o[seg];
                    else if (cur is JsonArray a && int.TryParse(seg, out var idx))
                        cur = idx >= 0 && idx < a.Count ? a[idx] : null;
                    else return null;
                }
                catch { return null; }
            }
            return cur;
        }

        public static string Str(JsonNode node, string path, string fallback = "")
        {
            var v = At(node, path);
            if (v == null) return fallback;
            try
            {
                if (v is JsonValue jv)
                {
                    if (jv.TryGetValue<string>(out var s)) return s ?? fallback;
                    if (jv.TryGetValue<bool>(out var b)) return b ? "true" : "false";
                    if (jv.TryGetValue<int>(out var i)) return i.ToString(CultureInfo.InvariantCulture);
                    if (jv.TryGetValue<long>(out var l)) return l.ToString(CultureInfo.InvariantCulture);
                    if (jv.TryGetValue<double>(out var d)) return d.ToString(CultureInfo.InvariantCulture);
                    if (jv.TryGetValue<decimal>(out var m)) return m.ToString(CultureInfo.InvariantCulture);
                }
                var raw = v.ToJsonString();
                if (raw.Length > 1 && raw[0] == '"' && raw[^1] == '"')
                    return System.Text.Json.JsonSerializer.Deserialize<string>(raw) ?? fallback;
                return raw.Length == 0 ? fallback : raw;
            }
            catch { return fallback; }
        }

        public static long Num(JsonNode node, string path, long fallback = 0)
        {
            var v = At(node, path);
            if (v == null) return fallback;
            try
            {
                if (v is JsonValue jv)
                {
                    if (jv.TryGetValue<long>(out var l)) return l;
                    if (jv.TryGetValue<int>(out var i)) return i;
                    if (jv.TryGetValue<double>(out var d)) return (long)d;
                    if (jv.TryGetValue<decimal>(out var m)) return (long)m;
                    if (jv.TryGetValue<bool>(out var b)) return b ? 1 : 0;
                    if (jv.TryGetValue<string>(out var s) && long.TryParse(s, NumberStyles.Any, CultureInfo.InvariantCulture, out var p)) return p;
                }
                var raw = v.ToJsonString().Trim('"');
                if (long.TryParse(raw, NumberStyles.Any, CultureInfo.InvariantCulture, out var q)) return q;
                if (double.TryParse(raw, NumberStyles.Any, CultureInfo.InvariantCulture, out var dd)) return (long)dd;
            }
            catch { }
            return fallback;
        }

        public static double Dbl(JsonNode node, string path, double fallback = 0)
        {
            var v = At(node, path);
            if (v == null) return fallback;
            try
            {
                if (v is JsonValue jv)
                {
                    if (jv.TryGetValue<double>(out var d)) return d;
                    if (jv.TryGetValue<long>(out var l)) return l;
                    if (jv.TryGetValue<int>(out var i)) return i;
                    if (jv.TryGetValue<decimal>(out var m)) return (double)m;
                    if (jv.TryGetValue<string>(out var s) && double.TryParse(s, NumberStyles.Any, CultureInfo.InvariantCulture, out var p)) return p;
                }
                var raw = v.ToJsonString().Trim('"');
                if (double.TryParse(raw, NumberStyles.Any, CultureInfo.InvariantCulture, out var q)) return q;
            }
            catch { }
            return fallback;
        }

        public static bool Bool(JsonNode node, string path, bool fallback = false)
        {
            var v = At(node, path);
            if (v == null) return fallback;
            try
            {
                if (v is JsonValue jv && jv.TryGetValue<bool>(out var b)) return b;
                var raw = v.ToJsonString().Trim('"').ToLowerInvariant();
                if (raw == "true" || raw == "1") return true;
                if (raw == "false" || raw == "0") return false;
            }
            catch { }
            return fallback;
        }

        public static JsonArray Arr(JsonNode node, string path)
        {
            return At(node, path) as JsonArray;
        }

        public static JsonObject Obj(JsonNode node, string path) => At(node, path) as JsonObject;

        public static string Fixed2(double v) => v.ToString("0.00", System.Globalization.CultureInfo.InvariantCulture);
    }
}

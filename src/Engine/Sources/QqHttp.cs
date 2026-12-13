using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.Json.Nodes;
using System.Threading.Tasks;

namespace OrangeJuiceMusic.Engine.Sources
{
    internal sealed class QqResponse
    {
        public int Status;
        public string Text = "";
        public JsonNode Json;
        public byte[] Bytes;
        public List<string> SetCookies = new();
        public string Location;
        public string Error;
    }

    /// <summary>
    /// QQ 音乐专用 HTTP 客户端。
    ///
    /// 三个不能照抄 CloudHttp 的地方：
    ///   1. jar 里除了 cookie 还要存元数据（uin / 昵称）。旧引擎把 __meta 混在同一个对象里，
    ///      发 Cookie 头时必须过滤掉 __ 前缀，否则会带上 __meta={...} 这种垃圾。
    ///   2. 登录链路的 Set-Cookie 会穿插 Expires=1970 的「墓碑」。软模式下已有值不被空值覆盖，
    ///      否则上一步刚拿到的 p_skey 会被清空，后面换 musickey 必失败。
    ///   3. 二维码是 PNG 图片，必须能拿原始字节，不能只读文本。
    /// </summary>
    internal sealed class QqHttp : IDisposable
    {
        private static readonly HttpClient Client = CreateClient();

        private readonly Dictionary<string, string> _jar = new(StringComparer.Ordinal);
        private readonly string _file;
        private readonly object _lock = new();
        private JsonObject _meta = new();

        public QqHttp(string cookieFile)
        {
            _file = cookieFile;
            Load();
        }

        private static HttpClient CreateClient()
        {
            var handler = new SocketsHttpHandler
            {
                AllowAutoRedirect = false,      // 登录跳转里的凭证要靠读 Location 自己取
                UseCookies = false,             // 登录态自己管，才能落盘 / 清除
                AutomaticDecompression = DecompressionMethods.All,
                ConnectTimeout = TimeSpan.FromSeconds(12),
                PooledConnectionLifetime = TimeSpan.FromMinutes(5),
                // 系统代理在长连接上会断流，直连更稳（与另两个源保持一致）
                UseProxy = false
            };
            return new HttpClient(handler) { Timeout = TimeSpan.FromSeconds(25) };
        }

        /* ---------------- Cookie 罐 ---------------- */

        public string CookieHeader
        {
            get
            {
                lock (_lock)
                {
                    var sb = new StringBuilder();
                    foreach (var kv in _jar)
                    {
                        if (kv.Key.StartsWith("__", StringComparison.Ordinal)) continue;
                        if (kv.Value.Length == 0) continue;
                        if (sb.Length > 0) sb.Append("; ");
                        sb.Append(kv.Key).Append('=').Append(kv.Value);
                    }
                    return sb.ToString();
                }
            }
        }

        public string Get(string name)
        {
            lock (_lock) return _jar.TryGetValue(name, out var v) ? v : null;
        }

        public void Set(string name, string value)
        {
            if (string.IsNullOrWhiteSpace(name) || string.IsNullOrEmpty(value)) return;
            name = name.Trim();
            if (name.StartsWith("__", StringComparison.Ordinal)) return;
            lock (_lock) _jar[name] = value.Trim();
        }

        public void Remove(string name)
        {
            lock (_lock) _jar.Remove(name);
        }

        /// <summary>首个非空者（旧引擎的 first(...)，用来兼容同一语义的多个键名）</summary>
        public string First(params string[] names)
        {
            foreach (var n in names)
            {
                var v = Get(n);
                if (!string.IsNullOrWhiteSpace(v)) return v.Trim();
            }
            return "";
        }

        public Dictionary<string, string> Snapshot()
        {
            lock (_lock) return new Dictionary<string, string>(_jar);
        }

        public void Replace(Dictionary<string, string> jar)
        {
            lock (_lock)
            {
                _jar.Clear();
                foreach (var kv in jar) _jar[kv.Key] = kv.Value;
            }
        }

        public string MetaUin
        {
            get => J.Str(_meta, "uin");
            set => _meta["uin"] = value ?? "";
        }

        public string MetaName
        {
            get => J.Str(_meta, "name");
            set => _meta["name"] = value ?? "";
        }

        public void ClearAll()
        {
            lock (_lock) _jar.Clear();
            _meta = new JsonObject();
            try { if (File.Exists(_file)) File.Delete(_file); } catch { }
        }

        public void Save()
        {
            try
            {
                var dir = Path.GetDirectoryName(_file);
                if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                var o = new JsonObject();
                lock (_lock) foreach (var kv in _jar) o[kv.Key] = kv.Value;
                o["__meta"] = _meta.DeepClone();
                File.WriteAllText(_file, o.ToJsonString(), new UTF8Encoding(false));
            }
            catch { }
        }

        private void Load()
        {
            try
            {
                if (!File.Exists(_file)) return;
                var node = CloudHttp.ParseJson(File.ReadAllText(_file));
                if (node is not JsonObject o) return;
                lock (_lock)
                {
                    foreach (var kv in o)
                    {
                        if (kv.Key == "__meta")
                        {
                            if (kv.Value is JsonObject m) _meta = (JsonObject)m.DeepClone();
                            continue;
                        }
                        var v = kv.Value?.ToString();
                        if (!string.IsNullOrEmpty(v)) _jar[kv.Key] = v;
                    }
                }
            }
            catch { }
        }

        /// <summary>
        /// 吸收 Set-Cookie。soft=true 时已有值不被「墓碑」清空（登录链路专用）。
        /// 返回是否有变化。
        /// </summary>
        public bool Absorb(IEnumerable<string> setCookies, bool soft)
        {
            var changed = false;
            foreach (var line in setCookies)
            {
                if (string.IsNullOrEmpty(line)) continue;
                var pair = line.Split(';')[0];
                int i = pair.IndexOf('=');
                if (i <= 0) continue;
                var k = pair.Substring(0, i).Trim();
                var v = pair.Substring(i + 1).Trim();
                if (k.Length == 0) continue;

                if (v.Length == 0 || v == "deleted")
                {
                    if (soft && Get(k) != null) continue;   // 软模式：不覆盖已有值
                    if (Get(k) != null) { Remove(k); changed = true; }
                    continue;
                }
                if (Get(k) != v) { Set(k, v); changed = true; }
            }
            if (changed) Save();
            return changed;
        }

        /* ---------------- 请求 ---------------- */

        public async Task<QqResponse> SendAsync(
            string url,
            string method = "GET",
            string body = null,
            string contentType = null,
            string referer = "https://y.qq.com/",
            bool absorb = true,
            bool soft = false,
            bool wantBytes = false,
            IDictionary<string, string> extraHeaders = null)
        {
            var res = new QqResponse();
            for (int attempt = 0; ; attempt++)
            {
                res = await SendOnceAsync(url, method, body, contentType, referer, absorb, soft, wantBytes, extraHeaders);
                // 网络抖动时对方会回 200 + 空体；GET 直接重放，POST 交给上层重签重试
                bool empty = res.Status == 200 && string.IsNullOrEmpty(res.Text) && (res.Bytes == null || res.Bytes.Length == 0);
                int maxRetry = (method == null || method == "GET") ? 3 : 0;
                if (!empty || attempt >= maxRetry) return res;
                await Task.Delay(300 * (attempt + 1));
            }
        }

        private async Task<QqResponse> SendOnceAsync(
            string url, string method, string body, string contentType,
            string referer, bool absorb, bool soft, bool wantBytes,
            IDictionary<string, string> extraHeaders)
        {
            var res = new QqResponse();
            try
            {
                using var req = new HttpRequestMessage(new HttpMethod(method ?? "GET"), url);
                req.Headers.TryAddWithoutValidation("User-Agent", CzPaths.Ua);
                if (!string.IsNullOrEmpty(referer)) req.Headers.TryAddWithoutValidation("Referer", referer);

                // 显式传 Cookie 的场合（扫码轮询只认 qrsig）必须整体替换，追加会变成两个 Cookie 头
                string overrideCookie = null;
                if (extraHeaders != null && extraHeaders.TryGetValue("Cookie", out var oc)) overrideCookie = oc;

                var ck = overrideCookie ?? CookieHeader;
                if (!string.IsNullOrEmpty(ck)) req.Headers.TryAddWithoutValidation("Cookie", ck);

                if (extraHeaders != null)
                    foreach (var kv in extraHeaders)
                    {
                        if (kv.Key == "Cookie") continue;
                        req.Headers.TryAddWithoutValidation(kv.Key, kv.Value);
                    }

                if (body != null)
                    req.Content = new StringContent(body, Encoding.UTF8,
                        string.IsNullOrEmpty(contentType) ? "application/json" : contentType);

                using var r = await Client.SendAsync(req, HttpCompletionOption.ResponseContentRead).ConfigureAwait(false);
                res.Status = (int)r.StatusCode;
                if (r.Headers.TryGetValues("Set-Cookie", out var sc)) res.SetCookies.AddRange(sc);
                res.Location = r.Headers.Location?.ToString();

                if (wantBytes)
                {
                    res.Bytes = await r.Content.ReadAsByteArrayAsync().ConfigureAwait(false);
                }
                else
                {
                    res.Text = await r.Content.ReadAsStringAsync().ConfigureAwait(false);
                    res.Json = CloudHttp.ParseJson(res.Text);
                }
            }
            catch (Exception ex)
            {
                res.Status = 0;
                res.Error = ErrorText(ex);
            }

            if (absorb && res.SetCookies.Count > 0) Absorb(res.SetCookies, soft);
            return res;
        }

        private static string ErrorText(Exception ex)
        {
            var t = ex.GetBaseException();
            if (t is TaskCanceledException) return "请求超时（网络不通或对方无响应）";
            if (t is HttpRequestException hre) return "网络错误：" + hre.Message;
            return t.Message;
        }

        public void Dispose() { }
    }
}

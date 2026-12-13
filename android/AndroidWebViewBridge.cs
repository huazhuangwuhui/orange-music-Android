using System;
using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using System.Threading.Tasks;
using Android.App;
using Android.OS;
using Android.Webkit;
using OrangeJuiceMusic.Engine;
using OrangeJuiceMusic.Engine.Sources;

namespace OrangeJuiceMusic.Android
{
    /// <summary>
    /// 安卓端的「真实浏览器」实现：用一个不显示的 WebView 在后台加载 music.163.com，
    /// 之后所有登录相关请求都在这个页面的上下文里发起（和桌面端 CDP 的方案等价）。
    ///
    /// 为什么必须这么做：网易云对「非浏览器环境」的扫码请求有账号级风控，
    /// 裸 HTTP 接口取 key 常被回 8821，或者 key 拿到了但轮询被判无效（800）。
    /// 在真实页面里 fetch，会带上完整的浏览器指纹与站点 cookie，才能像人一样走完。
    ///
    /// 与桌面端语义对齐：
    ///   UnikeyAsync  → 页面内 fetch /api/login/qrcode/unikey
    ///   PollAsync    → 页面内 fetch /api/login/qrcode/client/login，并顺手读出 cookie
    ///   ReadAsync    → 读 CookieManager 里音乐站点的 cookie
    ///   VisibleLogin → 仍然保留（用户想用账号密码时），但默认入口是扫码
    /// </summary>
    internal sealed class AndroidWebViewBridge : IBrowserBridge
    {
        private const string Music = "https://music.163.com";

        private readonly object _lock = new();
        private WebView _web;
        private Handler _handler;
        private bool _pageReady;
        private readonly ConcurrentQueue<Action> _queue = new();

        /* ================= 对外接口 ================= */

        public async Task<JsonObject> UnikeyAsync()
        {
            try
            {
                await EnsureAsync();
                // 在页面里发请求：Referer / Origin / cookie / UA 全部与真实浏览一致
                var node = await EvalAsync(
                    "(async()=>{try{" +
                    "const r=await fetch('/api/login/qrcode/unikey?type=1',{credentials:'include',headers:{Accept:'application/json'}});" +
                    "const j=await r.json();return (j&&j.unikey)||''}catch(e){return ''}})()");
                var k = AsText(node);
                return new JsonObject { ["ok"] = k.Length > 0, ["key"] = k, ["raw"] = node?.ToJsonString() ?? "null" };
            }
            catch (Exception ex)
            {
                return new JsonObject { ["ok"] = false, ["message"] = ex.Message };
            }
        }

        /// <summary>
        /// 把 EvaluateJavascript 拿回来的节点转成纯文本。
        ///
        /// 坑：Chromium 的 EvaluateJavascript 回调有时对 Promise 结果做额外一层字符串化，
        /// 字符串 'abc' 回来的是 "\"abc\""，再解析一次就成了 "{}" 之类的怪东西。
        /// 所以这里做「最多两层」的剥引号，并把 "{}"/"[]" 这种空对象视为无效。
        /// </summary>
        private static string AsText(JsonNode node)
        {
            if (node == null) return "";
            var raw = node is JsonValue jv && jv.TryGetValue<string>(out var s)
                ? (s ?? "")
                : node.ToJsonString();

            for (int guard = 0; guard < 2; guard++)
            {
                raw = raw.Trim();
                if (raw.Length < 2 || raw[0] != '"' || raw[raw.Length - 1] != '"') break;
                try { raw = System.Text.Json.JsonSerializer.Deserialize<string>(raw) ?? ""; }
                catch { raw = raw.Substring(1, raw.Length - 2); }
            }

            raw = raw.Trim();
            // 明显无效的占位值
            if (raw == "{}" || raw == "[]" || raw == "null" || raw == "undefined") return "";
            return raw;
        }

        public Task<JsonObject> OpenAsync(string key) =>
            // 页面已经在 music.163.com 上，无需跳转；保留语义即可
            Task.FromResult(new JsonObject { ["ok"] = true });

        public async Task<JsonObject> PollAsync(string key)
        {
            try
            {
                await EnsureAsync();
                // key 只允许安全字符，避免拼进 JS 时被注入
                var safe = System.Text.RegularExpressions.Regex.Replace(key ?? "", "[^A-Za-z0-9_-]", "");
                var node = await EvalAsync(
                    "(async()=>{try{" +
                    "const r=await fetch('/api/login/qrcode/client/login?key=" + safe + "&type=1'," +
                    "{credentials:'include',headers:{Accept:'application/json'}});" +
                    "const j=await r.json();return (j&&typeof j.code==='number')?j.code:-1}catch(e){return -1}})()");
                var cookies = ReadCookies();
                long c = -1;
                try
                {
                    var t = AsText(node);
                    if (!string.IsNullOrEmpty(t)) c = (long)double.Parse(t, System.Globalization.CultureInfo.InvariantCulture);
                }
                catch { }
                return new JsonObject
                {
                    ["ok"] = true,
                    ["code"] = c,
                    ["cookies"] = cookies
                };
            }
            catch (Exception ex)
            {
                return new JsonObject { ["ok"] = false, ["message"] = ex.Message };
            }
        }

        public Task<JsonObject> ReadAsync() => Task.FromResult(ReadCookies());

        public Task CloseAsync() => Task.CompletedTask;

        public Task ClearAsync() => LoginFlow.ClearCookiesAsync();

        public Task<JsonObject> InfoAsync()
        {
            var map = ReadCookies();
            var names = new JsonArray();
            foreach (var kv in map) names.Add(kv.Key);
            return Task.FromResult(new JsonObject
            {
                ["alive"] = _pageReady,
                ["url"] = _pageReady ? Music + "/" : "",
                ["cookies"] = names
            });
        }

        public Task<JsonObject> VisibleLoginAsync(int timeoutMs = 300000) =>
            LoginFlow.ShowAsync(timeoutMs);

        public Task<JsonObject> SilentLoginAsync()
        {
            var map = ReadCookies();
            var ok = map.ContainsKey("MUSIC_U") || map.ContainsKey("MUSIC_A");
            return Task.FromResult(new JsonObject { ["ok"] = ok, ["cookies"] = map });
        }

        public void Dispose()
        {
            try
            {
                var w = _web;
                _web = null;
                _pageReady = false;
                if (w != null)
                {
                    w.StopLoading();
                    w.Destroy();
                }
            }
            catch { }
        }

        /* ================= 隐藏 WebView 生命周期 ================= */

        /// <summary>
        /// 确保后台页面已经加载完成。
        /// WebView 必须在主线程创建，而引擎跑在后台线程，所以所有操作都要切回主线程。
        /// </summary>
        private Task EnsureAsync()
        {
            if (_pageReady && _web != null) return Task.CompletedTask;

            var tcs = new TaskCompletionSource<bool>();
            RunOnUi(() =>
            {
                try
                {
                    if (_web == null) CreateWebView();
                    // 页面可能还在加载：用一个"就绪"轮询等待
                    WaitReady(tcs, 0);
                }
                catch (Exception ex)
                {
                    tcs.TrySetException(ex);
                }
            });
            return tcs.Task;
        }

        private void WaitReady(TaskCompletionSource<bool> tcs, int attempt)
        {
            if (_pageReady)
            {
                tcs.TrySetResult(true);
                return;
            }
            // 最多等 20 秒（页面首屏通常 1-3 秒）
            if (attempt > 100)
            {
                tcs.TrySetException(new Exception("后台页面加载超时"));
                return;
            }
            _handler.PostDelayed(() =>
            {
                try
                {
                    if (_pageReady) { tcs.TrySetResult(true); return; }
                    WaitReady(tcs, attempt + 1);
                }
                catch (Exception ex) { tcs.TrySetException(ex); }
            }, 200);
        }

        private void CreateWebView()
        {
            var ctx = AppState.Current;
            if (ctx == null) throw new Exception("应用未在前台，无法初始化登录环境");

            _handler = new Handler(Looper.MainLooper);
            var w = new WebView(ctx);
            var s = w.Settings;
            s.JavaScriptEnabled = true;
            s.DomStorageEnabled = true;
            s.DatabaseEnabled = true;
            s.MixedContentMode = MixedContentHandling.AlwaysAllow;
            // 用移动端 UA：与手机网易云 App / 手机浏览器一致，风控更宽松
            s.UserAgentString = s.UserAgentString;
            w.SetWebViewClient(new ReadyClient(this));
            w.SetWebChromeClient(new WebChromeClient());

            // 尺寸给 0：不参与布局，纯后台宿主。
            // 显式设为 1x1 而不是 0x0 —— 部分机型的 WebView 在 0 尺寸下不执行 JS。
            w.Layout(0, 0, 1, 1);
            _web = w;

            // 放在 Activity 的根容器里，让它有宿主 Window（不可见、1x1，不参与布局）
            if (ctx is Activity a && a.Window != null && a.Window.DecorView is global::Android.Views.ViewGroup root)
            {
                var lp = new global::Android.Views.ViewGroup.LayoutParams(1, 1);
                root.AddView(w, lp);
                w.Visibility = global::Android.Views.ViewStates.Invisible;
            }

            w.LoadUrl(Music + "/");
        }

        private void RunOnUi(Action action)
        {
            var ctx = AppState.Current;
            if (ctx == null) { action(); return; }
            ctx.RunOnUiThread(action);
        }

        /// <summary>
        /// 把 JS 表达式丢给页面执行并取回结果。
        ///
        /// ⚠️ EvaluateJavascript 的回调拿到的已经是「JSON 字面量」文本：
        ///    表达式返回字符串 'abc' → 回调值是 "\"abc\""（带引号）
        ///    表达式返回对象          → 回调值是 '{"a":1}'
        /// 所以这里先按 JSON 解析；解析出的是字符串就原样返回，不要再二次处理。
        /// </summary>
        private Task<JsonNode> EvalAsync(string js)
        {
            var tcs = new TaskCompletionSource<JsonNode>();
            RunOnUi(() =>
            {
                var w = _web;
                if (w == null) { tcs.TrySetException(new Exception("登录环境未就绪")); return; }
                try
                {
                    w.EvaluateJavascript(js, new JsCallback(v =>
                    {
                        if (string.IsNullOrEmpty(v) || v == "null") { tcs.TrySetResult(null); return; }
                        try { tcs.TrySetResult(CloudHttp.ParseJson(v)); }
                        catch { tcs.TrySetResult(JsonValue.Create(v.Trim('"'))); }
                    }));
                }
                catch (Exception ex) { tcs.TrySetException(ex); }
            });
            return tcs.Task;
        }

        private sealed class JsCallback : Java.Lang.Object, IValueCallback
        {
            private readonly Action<string> _done;
            public JsCallback(Action<string> done) => _done = done;
            public void OnReceiveValue(Java.Lang.Object value) => _done(value?.ToString());
        }

        private sealed class ReadyClient : WebViewClient
        {
            private readonly AndroidWebViewBridge _owner;
            public ReadyClient(AndroidWebViewBridge owner) => _owner = owner;

            public override void OnPageFinished(WebView view, string url)
            {
                base.OnPageFinished(view, url);
                // 等到 music.163.com 首页加载完成，页面上下文才可用
                if (url != null && url.Contains("music.163.com"))
                    _owner._pageReady = true;
            }

            public override bool ShouldOverrideUrlLoading(WebView view, IWebResourceRequest request) => false;
        }

        /* ================= cookie ================= */

        /// <summary>读音乐站点 cookie，转成与桌面端一致的 { 名: 值 } 结构</summary>
        internal static JsonObject ReadCookies()
        {
            var obj = new JsonObject();
            try
            {
                var mc = CookieManager.Instance;
                var hosts = new[] { Music, "https://interface.music.163.com" };
                foreach (var host in hosts)
                {
                    var raw = mc.GetCookie(host);
                    if (string.IsNullOrEmpty(raw)) continue;
                    foreach (var part in raw.Split(';'))
                    {
                        var seg = part.Trim();
                        if (seg.Length == 0) continue;
                        int eq = seg.IndexOf('=');
                        if (eq <= 0) continue;
                        var name = seg.Substring(0, eq).Trim();
                        if (name.Length == 0) continue;
                        obj[name] = seg.Substring(eq + 1).Trim();
                    }
                }
            }
            catch { }
            return obj;
        }
    }
}

using System;
using System.Text.Json.Nodes;
using System.Threading.Tasks;
using Android.Content;
using Android.Webkit;

namespace OrangeJuiceMusic.Android
{
    /// <summary>
    /// 登录流程的中转站：引擎侧发起、界面侧完成、结果回给等待中的 Task。
    /// </summary>
    internal static class LoginFlow
    {
        private static TaskCompletionSource<JsonObject> _pending;

        public static Task<JsonObject> ShowAsync(int timeoutMs)
        {
            // 已有一次在等就先收掉，避免同时开两个窗口
            _pending?.TrySetResult(new JsonObject
            {
                ["ok"] = false,
                ["cancelled"] = true,
                ["message"] = "已取消上一次登录"
            });

            var tcs = new TaskCompletionSource<JsonObject>();
            _pending = tcs;

            var activity = AppState.Current;
            if (activity == null)
                return Task.FromResult(new JsonObject
                {
                    ["ok"] = false,
                    ["message"] = "应用未在前台，请回到橙汁音乐后重试"
                });

            activity.RunOnUiThread(() =>
            {
                try
                {
                    var intent = new Intent(activity, typeof(LoginActivity));
                    intent.PutExtra("timeoutMs", timeoutMs);
                    activity.StartActivity(intent);
                }
                catch (Exception ex)
                {
                    Complete(new JsonObject { ["ok"] = false, ["message"] = "打开登录页失败：" + ex.Message });
                }
            });

            if (timeoutMs > 0)
            {
                _ = Task.Delay(timeoutMs).ContinueWith(_ => Complete(new JsonObject
                {
                    ["ok"] = false,
                    ["cancelled"] = true,
                    ["message"] = "登录超时，请重试"
                }));
            }

            return tcs.Task;
        }

        public static void Complete(JsonObject result)
        {
            var t = _pending;
            _pending = null;
            try { t?.TrySetResult(result); } catch { }
        }

        /// <summary>
        /// 清掉音乐站点的登录 cookie。
        ///
        /// 不能用 RemoveAllCookies：那会把整个 WebView 里所有站点的 cookie 一并抹掉，
        /// 连 QQ 音乐、B 站的登录态都会一起丢。这里按站点逐个把 cookie 置空删除。
        /// </summary>
        public static Task ClearCookiesAsync()
        {
            try
            {
                var mc = CookieManager.Instance;
                var hosts = new[] { "https://music.163.com", "https://interface.music.163.com" };
                foreach (var host in hosts)
                {
                    var raw = mc.GetCookie(host);
                    if (string.IsNullOrEmpty(raw)) continue;
                    foreach (var part in raw.Split(';'))
                    {
                        var seg = part.Trim();
                        int eq = seg.IndexOf('=');
                        if (eq <= 0) continue;
                        var name = seg.Substring(0, eq).Trim();
                        if (name.Length == 0) continue;
                        // 空值 + Max-Age=0 即删除
                        mc.SetCookie(host, name + "=; Max-Age=0; Path=/");
                        mc.SetCookie(host, name + "=; Max-Age=0; Path=/; Domain=.music.163.com");
                    }
                }
                mc.Flush();
            }
            catch { }
            return Task.CompletedTask;
        }

    }
}

using System;
using System.Text.Json.Nodes;
using Android.App;
using Android.Content.PM;
using Android.Graphics;
using Android.OS;
using Android.Views;
using Android.Webkit;
using Android.Widget;

namespace OrangeJuiceMusic.Android
{
    /// <summary>
    /// 登录窗口：用系统 WebView 打开音乐站点的登录页，用户自己输账号密码。
    ///
    /// 为什么不用接口自带的二维码：手机扫自己屏幕上的码不现实，
    /// 而账号密码/验证码在真实浏览器内核里完成，风控通过率最高。
    /// 登录成功后（cookie 里出现登录凭证）自动关窗并回传，用户不需要点任何按钮。
    /// </summary>
    [Activity(
        Label = "登录",
        Theme = "@style/CzTheme",
        ConfigurationChanges = ConfigChanges.Orientation | ConfigChanges.ScreenSize
            | ConfigChanges.SmallestScreenSize | ConfigChanges.UiMode | ConfigChanges.KeyboardHidden)]
    public class LoginActivity : Activity
    {
        private const string Music = "https://music.163.com";
        private const string Target = Music + "/#/login";

        private WebView _web;
        private Handler _handler;
        private DateTime _deadline;
        private bool _done;

        protected override void OnCreate(Bundle savedInstanceState)
        {
            base.OnCreate(savedInstanceState);

            var timeoutMs = Intent?.GetIntExtra("timeoutMs", 300000) ?? 300000;
            _deadline = DateTime.UtcNow.AddMilliseconds(Math.Max(30000, timeoutMs));

            var root = new LinearLayout(this);
            root.Orientation = Orientation.Vertical;
            root.SetBackgroundColor(Color.ParseColor("#13100D"));

            // 顶部提示条：告诉用户登录完会自动返回，不用找按钮
            var bar = new TextView(this);
            bar.Text = "登录成功后将自动返回";
            bar.SetTextColor(Color.ParseColor("#C8B6A6"));
            bar.SetTextSize(global::Android.Util.ComplexUnitType.Sp, 12);
            bar.Gravity = GravityFlags.Center;
            bar.SetBackgroundColor(Color.ParseColor("#1E1813"));
            bar.SetPadding(0, Dp(12), 0, Dp(12));
            root.AddView(bar, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MatchParent, ViewGroup.LayoutParams.WrapContent));

            _web = new WebView(this);
            var s = _web.Settings;
            s.JavaScriptEnabled = true;
            s.DomStorageEnabled = true;
            s.DatabaseEnabled = true;
            s.MixedContentMode = MixedContentHandling.AlwaysAllow;
            _web.SetWebViewClient(new KeepInsideClient(this));
            root.AddView(_web, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MatchParent, ViewGroup.LayoutParams.MatchParent));
            // WebView 吃掉剩余高度
            ((LinearLayout.LayoutParams)_web.LayoutParameters).Weight = 1;

            SetContentView(root);

            // 干净的会话：先清掉旧 cookie，否则打开就是"已登录"状态，用户会困惑
            LoginFlow.ClearCookiesAsync().ContinueWith(_ =>
                RunOnUiThread(() => _web.LoadUrl(Target)));

            _handler = new Handler(Looper.MainLooper);
            Poll();
        }

        private int Dp(int v) => (int)Math.Round(v * Resources.DisplayMetrics.Density);

        /// <summary>轮询 cookie：出现登录凭证就立刻收工</summary>
        private void Poll()
        {
            if (_done) return;

            if (DateTime.UtcNow > _deadline)
            {
                FinishWith(new JsonObject { ["ok"] = false, ["cancelled"] = true, ["message"] = "登录超时" });
                return;
            }

            var cookies = AndroidWebViewBridge.ReadCookies();
            if (cookies.ContainsKey("MUSIC_U") || cookies.ContainsKey("MUSIC_A"))
            {
                try { CookieManager.Instance.Flush(); } catch { }
                FinishWith(new JsonObject { ["ok"] = true, ["cookies"] = cookies });
                return;
            }

            _handler.PostDelayed(Poll, 700);
        }

        private void FinishWith(JsonObject result)
        {
            if (_done) return;
            _done = true;
            LoginFlow.Complete(result);
            Finish();
        }

        public override void OnBackPressed()
        {
            FinishWith(new JsonObject
            {
                ["ok"] = false,
                ["cancelled"] = true,
                ["message"] = "已取消登录"
            });
        }

        protected override void OnDestroy()
        {
            try { _handler?.RemoveCallbacksAndMessages(null); } catch { }
            try { _web?.StopLoading(); _web?.Destroy(); } catch { }
            // 用户直接退出窗口的情况也要让等待方拿到结果，否则引擎侧会一直挂着
            if (!_done)
                FinishWith(new JsonObject { ["ok"] = false, ["cancelled"] = true, ["message"] = "已取消登录" });
            base.OnDestroy();
        }

        private sealed class KeepInsideClient : WebViewClient
        {
            private readonly LoginActivity _owner;
            public KeepInsideClient(LoginActivity owner) => _owner = owner;

            public override bool ShouldOverrideUrlLoading(WebView view, IWebResourceRequest request)
            {
                // 登录流程可能跳到 passport / 验证页，全部留在窗口内
                var host = request.Url?.Host ?? "";
                if (host.EndsWith("163.com", StringComparison.OrdinalIgnoreCase)
                    || host.EndsWith("126.net", StringComparison.OrdinalIgnoreCase)
                    || host.EndsWith("126.com", StringComparison.OrdinalIgnoreCase))
                    return false;
                return true;
            }
        }
    }
}

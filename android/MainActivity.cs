using System;
using System.Threading.Tasks;
using Android.App;
using Android.Content;
using Android.Content.PM;
using Android.Graphics;
using Android.OS;
using Android.Views;
using Android.Webkit;
using Android.Widget;

namespace OrangeJuiceMusic.Android
{
    /// <summary>
    /// 唯一的主界面：一个 WebView 承载与 Windows 版完全相同的界面。
    ///
    /// 界面资源由本地引擎（127.0.0.1 随机端口）提供，所以安卓端和桌面端跑的是同一套
    /// HTML/CSS/JS，改动一处两边同步。WebView 与引擎之间只通过 /api/* 通信。
    /// </summary>
    [Activity(
        Label = "橙汁音乐",
        MainLauncher = true,
        Theme = "@style/CzTheme",
        ConfigurationChanges = ConfigChanges.Orientation | ConfigChanges.ScreenSize
            | ConfigChanges.SmallestScreenSize | ConfigChanges.UiMode
            | ConfigChanges.Keyboard | ConfigChanges.KeyboardHidden)]
    public class MainActivity : Activity
    {
        private FrameLayout _root;
        private WebView _web;
        private LinearLayout _splash;
        private TextView _splashText;
        private bool _pageReady;
        private long _lastBackAt;

        protected override void OnCreate(Bundle savedInstanceState)
        {
            base.OnCreate(savedInstanceState);
            BuildUi();
            _ = BootAsync();
        }

        /* ---------------- 界面 ---------------- */

        private void BuildUi()
        {
            _root = new FrameLayout(this);
            _root.SetBackgroundColor(Color.ParseColor("#13100D"));

            _web = new WebView(this);
            _web.Visibility = ViewStates.Invisible;
            _root.AddView(_web, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MatchParent, ViewGroup.LayoutParams.MatchParent));

            // 启动遮罩：引擎要绑端口 + 解压前端，冷启动有几百毫秒空窗，
            // 直接显示白屏会像闪一下，这里用品牌底色过渡
            _splash = new LinearLayout(this);
            _splash.Orientation = Orientation.Vertical;
            _splash.SetGravity(GravityFlags.Center);
            _splash.SetBackgroundColor(Color.ParseColor("#13100D"));

            var logo = new TextView(this);
            logo.Text = "🍊";
            logo.SetTextSize(global::Android.Util.ComplexUnitType.Sp, 46);
            logo.Gravity = GravityFlags.Center;
            _splash.AddView(logo);

            _splashText = new TextView(this);
            _splashText.Text = "正在准备音乐…";
            _splashText.SetTextColor(Color.ParseColor("#8C7A6B"));
            _splashText.SetTextSize(global::Android.Util.ComplexUnitType.Sp, 13);
            _splashText.Gravity = GravityFlags.Center;
            var tlp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WrapContent, ViewGroup.LayoutParams.WrapContent);
            tlp.TopMargin = Dp(10);
            _splash.AddView(_splashText, tlp);

            _root.AddView(_splash, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MatchParent, ViewGroup.LayoutParams.MatchParent));

            SetContentView(_root);
            ConfigureWebView();
        }

        private int Dp(int value) =>
            (int)Math.Round(value * Resources.DisplayMetrics.Density);

        private void ConfigureWebView()
        {
            var s = _web.Settings;
            s.JavaScriptEnabled = true;
            s.DomStorageEnabled = true;
            s.DatabaseEnabled = true;
            // 音乐应用必须允许无手势自动播放，否则播下一首会被拦
            s.MediaPlaybackRequiresUserGesture = false;
            s.LoadWithOverviewMode = true;
            s.UseWideViewPort = true;
            s.SetSupportZoom(false);
            s.BuiltInZoomControls = false;
            s.DisplayZoomControls = false;
            s.CacheMode = CacheModes.Default;
            // 页面来自 http://127.0.0.1，封面/音频走 https，混用需显式放开
            s.MixedContentMode = MixedContentHandling.AlwaysAllow;

            _web.SetWebViewClient(new CzWebViewClient(this));
            _web.SetWebChromeClient(new CzChromeClient());
            _web.SetBackgroundColor(Color.ParseColor("#17110D"));
            // 允许 Chrome DevTools 调试（chrome://inspect），排查界面问题必需
            WebView.SetWebContentsDebuggingEnabled(true);

            // 数据持久化：歌单/收藏/队列镜像到 app 私有目录，
            // 否则升级重装会清空 WebView 的 localStorage
            try { _web.AddJavascriptInterface(new CzStore(this), "czStore"); }
            catch (Exception ex) { AppLog.Write("czStore 注册失败: " + ex.Message); }
            // 应用内更新：多镜像分片下载 + PackageInstaller 装包（见 CzUpdater.cs）
            try { _web.AddJavascriptInterface(new CzUpdater(this), "czUpdate"); }
            catch (Exception ex) { AppLog.Write("czUpdate 注册失败: " + ex.Message); }
        }

        /* ---------------- 启动 ---------------- */

        private async Task BootAsync()
        {
            var ok = await AndroidEngineHost.StartAsync(this);
            if (!ok)
            {
                RunOnUiThread(() => ShowFatal("引擎启动失败\n\n" + AppLog.ReadAll()));
                return;
            }

            // 安卓端加载独立的移动端界面（m/），与桌面端 index.html 互不干扰；
            // 引擎静态服务对 /m/ 目录不映射 index.html，必须写全路径。
            var url = AndroidEngineHost.BaseUrl + "m/index.html";
            AppLog.Write("webview: 载入 " + url);
            RunOnUiThread(() => _web.LoadUrl(url));
        }

        private void ShowFatal(string message)
        {
            _splashText.Text = message;
            _splashText.SetTextColor(Color.ParseColor("#FF8A65"));
            _splashText.SetPadding(Dp(24), 0, Dp(24), 0);
        }

        /* ---------------- 回调 ---------------- */

        private sealed class CzWebViewClient : WebViewClient
        {
            private readonly MainActivity _owner;
            public CzWebViewClient(MainActivity owner) => _owner = owner;

            public override void OnPageFinished(WebView view, string url)
            {
                base.OnPageFinished(view, url);
                if (_owner._pageReady) return;
                _owner._pageReady = true;
                _owner._web.Visibility = ViewStates.Visible;
                _owner._splash.Animate().Alpha(0f).SetDuration(220).WithEndAction(
                    new Java.Lang.Runnable(() => _owner._splash.Visibility = ViewStates.Gone));
                AppLog.Write("webview: 首页已加载 " + url);
            }

            public override bool ShouldOverrideUrlLoading(WebView view, IWebResourceRequest request)
            {
                // 站内跳转留在 WebView；外链（如帮助文档）交给系统浏览器
                var url = request.Url?.ToString() ?? "";
                if (url.StartsWith("http://127.0.0.1", StringComparison.Ordinal)) return false;

                try
                {
                    var intent = new Intent(Intent.ActionView, global::Android.Net.Uri.Parse(url));
                    intent.AddFlags(ActivityFlags.NewTask);
                    _owner.StartActivity(intent);
                }
                catch { }
                return true;
            }

            public override void OnReceivedError(WebView view, IWebResourceRequest request, WebResourceError error)
            {
                base.OnReceivedError(view, request, error);
                // 主文档失败才算致命；子资源（封面/音频）失败交给前端自己的兜底
                if (request.IsForMainFrame == true)
                {
                    AppLog.Write("webview: 主文档加载失败 " + error?.Description + " " + request.Url);
                    _owner.ShowFatal("界面加载失败，请重启应用\n\n" + error?.Description);
                }
            }
        }

        private sealed class CzChromeClient : WebChromeClient
        {
            public override bool OnConsoleMessage(ConsoleMessage msg)
            {
                AppLog.Write("js: " + msg.Message());
                return true;
            }
        }

        /* ---------------- 生命周期 ---------------- */

        protected override void OnResume()
        {
            base.OnResume();
            // 引擎侧（后台线程）要弹登录页时需要拿到前台 Activity
            AppState.Attach(this);
            // 回到前台就不需要常驻通知了
            PlaybackService.Stop(this);
            EnsureNotificationPermission();
        }

        protected override void OnPause()
        {
            // 刻意不在这里 Detach AppState：WebView 里的点击常带来瞬时 OnPause，
            // 清掉引用会让「打开登录窗口」直接失败。引用只在 OnDestroy 里清。
            // 也刻意不调 _web.OnPause()：那会连同音频一起暂停，切到后台就断歌。
            // 音乐类应用的预期是「退到后台继续放」，所以这里只记录状态，
            // 并用前台服务把进程保住，免得几分钟后系统回收导致音乐突然停。
            base.OnPause();
            if (!IsFinishing) PlaybackService.Start(this);
        }

        /// <summary>Android 13+ 需要用户授权才能显示通知（否则前台服务的提示看不见）</summary>
        private void EnsureNotificationPermission()
        {
            try
            {
                if (Build.VERSION.SdkInt < BuildVersionCodes.Tiramisu) return;
                if (CheckSelfPermission("android.permission.POST_NOTIFICATIONS")
                    == global::Android.Content.PM.Permission.Granted) return;
                RequestPermissions(new[] { "android.permission.POST_NOTIFICATIONS" }, 1001);
            }
            catch { }
        }

        public override void OnBackPressed()
        {
            // 优先交给前端处理（它可能开着详情页/歌词页/侧栏）
            _web?.EvaluateJavascript(
                "(function(){try{return (window.czAndroidBack&&window.czAndroidBack())?'1':'0'}catch(e){return '0'}})()",
                new CzCallback(handled =>
                {
                    if (handled == "1") return;
                    if (_web.CanGoBack()) { _web.GoBack(); return; }
                    ConfirmExit();
                }));
        }

        private void ConfirmExit()
        {
            var now = Java.Lang.JavaSystem.CurrentTimeMillis();
            if (now - _lastBackAt < 2000)
            {
                FinishAndRemoveTask();
                return;
            }
            _lastBackAt = now;
            Toast.MakeText(this, "再按一次退出", ToastLength.Short).Show();
        }

        private sealed class CzCallback : Java.Lang.Object, IValueCallback
        {
            private readonly Action<string> _fn;
            public CzCallback(Action<string> fn) => _fn = fn;
            public void OnReceiveValue(Java.Lang.Object value) =>
                _fn(value?.ToString()?.Trim('"') ?? "");
        }

        protected override void OnDestroy()
        {
            AppState.Detach(this);
            try
            {
                _web?.StopLoading();
                _web?.Destroy();
            }
            catch { }
            base.OnDestroy();
        }
    }
}

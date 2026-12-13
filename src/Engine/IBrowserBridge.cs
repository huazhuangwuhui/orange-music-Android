using System;
using System.Threading.Tasks;
using System.Text.Json.Nodes;

namespace OrangeJuiceMusic.Engine
{
    /// <summary>
    /// 「借用户真实浏览器完成登录」的抽象。
    ///
    /// 之所以需要它：云端音源的扫码/账密登录在服务端侧有账号级风控，
    /// 直接用接口自带的二维码会被判为异常环境（8821），必须让真实浏览器去走登录流程，
    /// 拿到它写下的 cookie 再交给引擎。
    ///
    /// 桌面端用外部 Chromium + CDP 实现（BrowserBridge）；
    /// 安卓端用系统 WebView 的 CookieManager 实现（更简单，本身就是真实浏览器内核）。
    /// </summary>
    internal interface IBrowserBridge : IDisposable
    {
        /// <summary>申请扫码 key（二维码内容由调用方据此生成）</summary>
        Task<JsonObject> UnikeyAsync();

        /// <summary>把 key 交给浏览器，让它在页面上完成扫码</summary>
        Task<JsonObject> OpenAsync(string key);

        /// <summary>轮询扫码结果，成功时带回 cookie</summary>
        Task<JsonObject> PollAsync(string key);

        /// <summary>一次性读走浏览器当前所有 cookie（通用导入）</summary>
        Task<JsonObject> ReadAsync();

        Task CloseAsync();

        Task ClearAsync();

        /// <summary>探测浏览器是否可用（用于状态展示）</summary>
        Task<JsonObject> InfoAsync();

        /// <summary>可见窗口登录：弹出浏览器让用户手动登录，返回抓到的 cookie</summary>
        Task<JsonObject> VisibleLoginAsync(int timeoutMs = 300000);

        /// <summary>静默登录：用已存在的会话直接取 cookie</summary>
        Task<JsonObject> SilentLoginAsync();
    }

    /// <summary>
    /// 按平台挑选浏览器桥实现。
    /// 桌面端是「拉起外部 Chromium + CDP」，安卓端是「进程内 WebView + CookieManager」，
    /// 两者的登录能力语义一致，因此音源侧只认接口。
    /// </summary>
    internal static class BridgeFactory
    {
        public static IBrowserBridge Create()
        {
#if ANDROID
            return new global::OrangeJuiceMusic.Android.AndroidWebViewBridge();
#else
            return new BrowserBridge();
#endif
        }
    }
}

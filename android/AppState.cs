using System;
using Android.App;

namespace OrangeJuiceMusic.Android
{
    /// <summary>
    /// 记录当前的 Activity，供引擎侧（后台线程）发起界面交互时使用。
    /// 引擎在后台线程跑，而弹登录页、读 Cookie 都必须回到主线程并有 Activity 上下文。
    ///
    /// ⚠️ 关键：不能在 OnPause 里清空。
    /// WebView 里点按钮常常伴随焦点变化/软键盘弹出，Activity 会瞬间 OnPause，
    /// 如果这时把引用清掉，引擎拿到的就是 null，弹登录窗口会直接失败
    /// （表现为「点了按钮但什么都没发生」）。这里只在真正销毁时才清。
    /// </summary>
    internal static class AppState
    {
        private static WeakReference<Activity> _current;

        public static Activity Current
        {
            get
            {
                var weak = _current;
                if (weak == null) return null;
                Activity activity;
                return weak.TryGetTarget(out activity) ? activity : null;
            }
        }

        public static void Attach(Activity activity) => _current = new WeakReference<Activity>(activity);

        /// <summary>仅在 Activity 真正销毁时调用</summary>
        public static void Detach(Activity activity)
        {
            if (Current == activity) _current = null;
        }
    }
}

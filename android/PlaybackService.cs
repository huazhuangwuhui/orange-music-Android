using Android.App;
using Android.Content;
using Android.OS;

namespace OrangeJuiceMusic.Android
{
    /// <summary>
    /// 后台播放保活服务。
    ///
    /// WebView 里的音频退到后台仍会继续播，但整个进程会被系统当成普通后台进程 ——
    /// 几分钟不回来就可能被回收，表现为"音乐突然停"。
    /// 挂一个 mediaPlayback 类型的前台服务，系统就不会随手回收。
    ///
    /// 只在退到后台时启动、回到前台立刻撤掉，避免常驻通知打扰用户。
    /// 用原生 Notification.Builder（minSdk 26 已支持 channel 构造），
    /// 不引入 AndroidX 依赖，包体更小。
    /// </summary>
    [Service(
        Exported = false,
        ForegroundServiceType = global::Android.Content.PM.ForegroundService.TypeMediaPlayback)]
    public class PlaybackService : Service
    {
        private const string ChannelId = "cz_playback";
        private const int NotificationId = 1001;

        public override IBinder OnBind(Intent intent) => null;

        public override StartCommandResult OnStartCommand(Intent intent, StartCommandFlags flags, int startId)
        {
            EnsureChannel();
            try
            {
                StartForeground(NotificationId, BuildNotification());
            }
            catch (System.Exception ex)
            {
                AppLog.Write("foreground: 启动失败 " + ex.Message);
            }
            return StartCommandResult.NotSticky;
        }

        public override void OnDestroy()
        {
            try { StopForeground(true); } catch { }
            base.OnDestroy();
        }

        private void EnsureChannel()
        {
            if (Build.VERSION.SdkInt < BuildVersionCodes.O) return;
            var nm = (NotificationManager)GetSystemService(NotificationService);
            if (nm == null) return;
            if (nm.GetNotificationChannel(ChannelId) != null) return;

            var channel = new NotificationChannel(ChannelId, "后台播放", NotificationImportance.Low)
            {
                Description = "退到后台时保持音乐继续播放"
            };
            channel.SetShowBadge(false);
            nm.CreateNotificationChannel(channel);
        }

        private Notification BuildNotification()
        {
            var launch = PackageManager?.GetLaunchIntentForPackage(PackageName ?? "");
            PendingIntent pending = null;
            if (launch != null)
            {
                launch.AddFlags(ActivityFlags.SingleTop);
                pending = PendingIntent.GetActivity(
                    this, 0, launch,
                    PendingIntentFlags.UpdateCurrent | PendingIntentFlags.Immutable);
            }

            var builder = new Notification.Builder(this, ChannelId)
                .SetContentTitle("橙汁音乐")
                .SetContentText("正在后台播放")
                .SetSmallIcon(Resource.Mipmap.appicon)
                .SetOngoing(true)
                .SetShowWhen(false);

            if (pending != null) builder.SetContentIntent(pending);
            return builder.Build();
        }

        /* ---------------- 对外入口 ---------------- */

        public static void Start(Context context)
        {
            try
            {
                var intent = new Intent(context, typeof(PlaybackService));
                if (Build.VERSION.SdkInt >= BuildVersionCodes.O)
                    context.StartForegroundService(intent);
                else
                    context.StartService(intent);
            }
            catch (System.Exception ex)
            {
                // 系统限制后台启动时会抛（例如从后台被拉起）。忽略即可：
                // 最坏情况是没有保活，播放本身不受影响
                AppLog.Write("foreground: " + ex.Message);
            }
        }

        public static void Stop(Context context)
        {
            try { context.StopService(new Intent(context, typeof(PlaybackService))); }
            catch { }
        }
    }
}

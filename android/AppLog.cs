using System;
using System.IO;
using Android.App;

namespace OrangeJuiceMusic.Android
{
    /// <summary>
    /// 安卓端日志：同时写 logcat 与私有目录文件。
    /// 写文件是为了让用户（或远程排障）不用连 USB 也能拿到启动失败原因。
    /// </summary>
    internal static class AppLog
    {
        private const string Tag = "OrangeJuice";
        private const long MaxBytes = 256 * 1024;
        private static readonly object Gate = new();

        public static void Write(string message)
        {
            try { global::Android.Util.Log.Info(Tag, message ?? ""); } catch { }

            try
            {
                lock (Gate)
                {
                    var dir = Application.Context.FilesDir?.AbsolutePath;
                    if (string.IsNullOrEmpty(dir)) return;
                    var file = Path.Combine(dir, "app.log");

                    try
                    {
                        var fi = new FileInfo(file);
                        if (fi.Exists && fi.Length > MaxBytes)
                        {
                            // 超限时只留后半段，避免长期运行把用户空间撑满
                            var all = File.ReadAllText(file);
                            File.WriteAllText(file, all.Substring(all.Length / 2));
                        }
                    }
                    catch { }

                    var line = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss")
                               + " " + (message ?? "").Replace("\r", " ").Replace("\n", " ") + "\n";
                    File.AppendAllText(file, line);
                }
            }
            catch { }
        }

        public static string ReadAll()
        {
            try
            {
                var dir = Application.Context.FilesDir?.AbsolutePath;
                if (string.IsNullOrEmpty(dir)) return "";
                var file = Path.Combine(dir, "app.log");
                return File.Exists(file) ? File.ReadAllText(file) : "";
            }
            catch { return ""; }
        }
    }
}

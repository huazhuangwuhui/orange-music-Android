using System;
using System.IO;
using System.Text;
using Android.Content;
using Java.Interop;
using Android.Webkit;

namespace OrangeJuiceMusic.Android
{
    /// <summary>
    /// 给前端用的键值存储桥（window.czStore）。
    ///
    /// 为什么不直接用 localStorage：安卓每次 adb install -r 升级，
    /// WebView 的 DomStorage 目录会被重置，歌单/收藏/播放队列全丢。
    /// 这里把数据落到 app 私有 files/store/ 下的普通文件，
    /// 只要不卸载 app、不清数据，升级重装都能读回来。
    ///
    /// 前端调用约定（见 app.js 的 store 对象）：
    ///   window.czStore.write(key, jsonString)
    ///   window.czStore.read(key) -> jsonString | null
    /// </summary>
    public sealed class CzStore : Java.Lang.Object
    {
        private readonly string _dir;
        private readonly object _lock = new object();

        public CzStore(Context ctx)
        {
            _dir = Path.Combine(ctx.FilesDir.AbsolutePath, "store");
            try { Directory.CreateDirectory(_dir); } catch { }
        }

        /// <summary>键名做安全化处理：只保留字母数字下划线和横杠</summary>
        private string PathOf(string key)
        {
            var sb = new StringBuilder();
            foreach (var c in key)
                sb.Append(char.IsLetterOrDigit(c) || c == '_' || c == '-' ? c : '_');
            return Path.Combine(_dir, sb.ToString() + ".json");
        }

        [JavascriptInterface]
        [Export("write")]
        public void Write(string key, string value)
        {
            if (string.IsNullOrEmpty(key) || value == null) return;
            lock (_lock)
            {
                try
                {
                    var path = PathOf(key);
                    // 先写临时文件再替换：写一半掉电/被杀也不会把原数据弄坏
                    var tmp = path + ".tmp";
                    File.WriteAllText(tmp, value, Encoding.UTF8);
                    if (File.Exists(path)) File.Delete(path);
                    File.Move(tmp, path);
                }
                catch (Exception ex) { AppLog.Write("czStore.write 失败: " + ex.Message); }
            }
        }

        [JavascriptInterface]
        [Export("read")]
        public string Read(string key)
        {
            if (string.IsNullOrEmpty(key)) return null;
            lock (_lock)
            {
                try
                {
                    var path = PathOf(key);
                    if (!File.Exists(path)) return null;
                    var txt = File.ReadAllText(path, Encoding.UTF8);
                    return string.IsNullOrWhiteSpace(txt) ? null : txt;
                }
                catch (Exception ex)
                {
                    AppLog.Write("czStore.read 失败: " + ex.Message);
                    return null;
                }
            }
        }
    }
}

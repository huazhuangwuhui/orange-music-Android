using System;
using System.Collections.Concurrent;
using System.IO;
using System.Security.Cryptography;
using System.Text;

namespace OrangeJuiceMusic.Engine
{
    /// <summary>引擎运行时路径与常量（与 engine/*.js 的约定保持一致）</summary>
    internal static class CzPaths
    {
        public const string Ua =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

        /// <summary>用户数据目录：优先 CZ_DATA，否则 engine/data</summary>
        public static string DataDir
        {
            get
            {
                var env = Environment.GetEnvironmentVariable("CZ_DATA");
                if (!string.IsNullOrWhiteSpace(env)) return env;
                return Path.Combine(AppContext.BaseDirectory, "engine", "data");
            }
        }

        /// <summary>前端静态资源目录：优先 CZ_WEB_ROOT，否则 engine/src</summary>
        public static string WebRoot
        {
            get
            {
                var env = Environment.GetEnvironmentVariable("CZ_WEB_ROOT");
                if (!string.IsNullOrWhiteSpace(env)) return env;
                return Path.Combine(AppContext.BaseDirectory, "engine", "src");
            }
        }

        public static string LibraryFile => Path.Combine(DataDir, "library.json");
        public static string ErrorLog => Path.Combine(DataDir, "app-error.log");
        public static string ImgCacheDir => Path.Combine(DataDir, "cache", "img");

        public static void EnsureDir()
        {
            try { Directory.CreateDirectory(DataDir); } catch { }
        }

        public static string Md5Hex(string text)
        {
            var bytes = MD5.HashData(Encoding.UTF8.GetBytes(text ?? ""));
            return Convert.ToHexString(bytes).ToLowerInvariant();
        }
    }

    /// <summary>结构化异常日志，落到 data/app-error.log，单文件上限 512KB</summary>
    internal static class CzLog
    {
        private const long MaxSize = 512 * 1024;
        private static readonly object Lock = new();

        public static void Error(string level, string source, string message, string detail = null)
        {
            try
            {
                CzPaths.EnsureDir();
                var ts = DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ");
                var line = "[" + ts + "] [" + Safe(level) + "] [" + Safe(source) + "] " + Safe(message)
                           + (string.IsNullOrEmpty(detail) ? "" : " | " + Safe(detail)) + "\n";

                lock (Lock)
                {
                    var file = CzPaths.ErrorLog;
                    long size = 0;
                    try { size = new FileInfo(file).Length; } catch { }

                    if (size > MaxSize)
                    {
                        // 超限时保留后半段，避免长期运行撑爆磁盘
                        try
                        {
                            var old = File.ReadAllText(file);
                            var tail = old.Substring(old.Length / 2);
                            var nl = tail.IndexOf('\n');
                            File.WriteAllText(file, (nl >= 0 ? tail.Substring(nl + 1) : tail) + line, Encoding.UTF8);
                            return;
                        }
                        catch { }
                    }
                    File.AppendAllText(file, line, Encoding.UTF8);
                }
            }
            catch { }
        }

        private static string Safe(string s)
        {
            if (s == null) return "";
            var one = s.Replace("\r", " ").Replace("\n", " ");
            return one.Length > 500 ? one.Substring(0, 500) : one;
        }

        public static string ReadTail(int maxChars = 60000)
        {
            try
            {
                var text = File.ReadAllText(CzPaths.ErrorLog);
                return text.Length <= maxChars ? text : text.Substring(text.Length - maxChars);
            }
            catch { return ""; }
        }
    }

    /// <summary>流地址 token：前端拿到 /audio/xxx，真实上游地址只留在服务端</summary>
    internal sealed class CzStreamToken
    {
        public string Url;
        public long At;
        public string Referer;
        public string Mime;
        public bool Netease;
        public bool Qq;
    }

    internal sealed class CzTokenStore
    {
        private readonly ConcurrentDictionary<string, CzStreamToken> _audio = new();
        private readonly ConcurrentDictionary<string, CzStreamToken> _video = new();

        public static string NewId()
        {
            Span<byte> buf = stackalloc byte[12];
            RandomNumberGenerator.Fill(buf);
            return Convert.ToHexString(buf).ToLowerInvariant();
        }

        public string AddAudio(string url, string referer = null, bool netease = false, bool qq = false)
        {
            var id = NewId();
            _audio[id] = new CzStreamToken { Url = url, At = Now(), Referer = referer, Netease = netease, Qq = qq };
            Trim(_audio, 200, TimeSpan.FromHours(4));
            return id;
        }

        public string AddVideo(string url, string referer = null, string mime = null)
        {
            var id = NewId();
            _video[id] = new CzStreamToken { Url = url, At = Now(), Referer = referer, Mime = mime };
            Trim(_video, 60, TimeSpan.FromHours(4));
            return id;
        }

        public CzStreamToken GetAudio(string id) => id != null && _audio.TryGetValue(id, out var t) ? t : null;

        public CzStreamToken GetVideo(string id) => id != null && _video.TryGetValue(id, out var t) ? t : null;

        private static long Now() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

        private static void Trim(ConcurrentDictionary<string, CzStreamToken> map, int max, TimeSpan ttl)
        {
            if (map.Count <= max) return;
            var cutoff = Now() - (long)ttl.TotalMilliseconds;
            foreach (var kv in map)
                if (kv.Value.At < cutoff) map.TryRemove(kv.Key, out _);
        }
    }
}

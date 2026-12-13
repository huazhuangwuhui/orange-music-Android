using System;
using System.IO;
using System.Threading.Tasks;
using Android.Content;
using Android.Content.Res;
using OrangeJuiceMusic.Engine;
using OrangeJuiceMusic.Engine.Sources;

namespace OrangeJuiceMusic.Android
{
    /// <summary>
    /// 安卓端的引擎宿主。
    ///
    /// 与 Windows 版的关键差异只有三处，其余全部复用同一份引擎源码：
    ///   1. 数据目录落在应用私有空间 files/data（无需任何存储权限）
    ///   2. 前端静态资源在 APK 的 assets 里，首次启动解压到 files/www（引擎仍按文件路径服务）
    ///   3. 不带 UpdateManager —— 安卓的升级走应用商店/APK 覆盖安装，不需要自更新逻辑
    /// </summary>
    internal static class AndroidEngineHost
    {
        private static readonly object Gate = new();
        private static CzEngine _engine;
        private static Task<bool> _pending;

        public static string BaseUrl => _engine?.BaseUrl ?? "";
        public static bool IsRunning => _engine != null;
        public static string DataDir { get; private set; }
        public static string WebRoot { get; private set; }

        /// <summary>幂等启动：Activity 重建、多入口调用都只会真正启动一次</summary>
        public static Task<bool> StartAsync(Context context)
        {
            lock (Gate)
            {
                if (_engine != null) return Task.FromResult(true);
                return _pending ??= Task.Run(() => Boot(context.ApplicationContext));
            }
        }

        private static bool Boot(Context ctx)
        {
            try
            {
                DataDir = Path.Combine(ctx.FilesDir.AbsolutePath, "data");
                Directory.CreateDirectory(DataDir);

                // 必须在构造音源之前设置：cookie 罐、歌词缓存、library.json 都按它定位
                Environment.SetEnvironmentVariable("CZ_DATA", DataDir);

                WebRoot = ExtractWeb(ctx);
                Environment.SetEnvironmentVariable("CZ_WEB_ROOT", WebRoot);

                SeedData(ctx);

                var engine = new CzEngine(0);

                // 与 Windows 版相同的注册顺序：主源 → 云端 → 正版库
                var video = new SourceB(engine);
                var cloud = new SourceA(engine);
                var licensed = new SourceC(engine);
                engine.Register(video);
                engine.Register(cloud);
                engine.Register(licensed);
                engine.Register(new OrangeJuiceMusic.Engine.Sources.DownloadManager(cloud, licensed));

                // 歌词兜底链：正版库优先（翻唱/无版权曲目常只有那边有词），再回云端
                LyricProviders.Register(licensed);
                LyricProviders.Register(cloud);

                engine.Start();
                _engine = engine;
                AppLog.Write("engine: 已启动 " + engine.BaseUrl);
                return true;
            }
            catch (Exception ex)
            {
                AppLog.Write("engine: 启动失败 " + ex);
                return false;
            }
        }

        /* ---------------- 首次运行数据 ---------------- */

        private static void SeedData(Context ctx)
        {
            try
            {
                var children = ctx.Assets.List("seed");
                if (children == null || children.Length == 0) return;
                foreach (var name in children)
                {
                    var target = Path.Combine(DataDir, name);
                    if (File.Exists(target)) continue;      // 绝不覆盖用户既有登录态
                    using var input = ctx.Assets.Open("seed/" + name);
                    using var output = File.Create(target);
                    input.CopyTo(output);
                }
            }
            catch (Exception ex) { AppLog.Write("seed: " + ex.Message); }
        }

        /// <summary>
        /// 把 assets/www 解压到私有目录。用 APK 的安装/更新时间做标记，
        /// 应用升级后自动重新铺一遍，平时不重复解压。
        /// </summary>
        private static string ExtractWeb(Context ctx)
        {
            var target = Path.Combine(ctx.FilesDir.AbsolutePath, "www");
            long stamp = 0;
            try
            {
                stamp = ctx.PackageManager.GetPackageInfo(ctx.PackageName, 0).LastUpdateTime;
            }
            catch { }

            var stampFile = Path.Combine(target, ".asset-stamp");
            try
            {
                if (File.Exists(stampFile)
                    && File.ReadAllText(stampFile).Trim() == stamp.ToString()
                    && File.Exists(Path.Combine(target, "index.html")))
                    return target;
            }
            catch { }

            try
            {
                if (Directory.Exists(target)) Directory.Delete(target, true);
                Directory.CreateDirectory(target);
                CopyAssets(ctx.Assets, "www", target);
                File.WriteAllText(stampFile, stamp.ToString());
            }
            catch (Exception ex)
            {
                AppLog.Write("extract web: " + ex.Message);
            }
            return target;
        }

        private static void CopyAssets(AssetManager assets, string path, string dest)
        {
            var names = assets.List(path);
            if (names == null || names.Length == 0)
            {
                using var input = assets.Open(path);
                using var output = File.Create(dest);
                input.CopyTo(output);
                return;
            }

            Directory.CreateDirectory(dest);
            foreach (var name in names)
            {
                var childSrc = path + "/" + name;
                var childDest = Path.Combine(dest, name);
                var grand = assets.List(childSrc);
                if (grand != null && grand.Length > 0)
                    CopyAssets(assets, childSrc, childDest);
                else
                {
                    try
                    {
                        using var input = assets.Open(childSrc);
                        using var output = File.Create(childDest);
                        input.CopyTo(output);
                    }
                    catch { /* 空目录，忽略 */ }
                }
            }
        }

        public static void Shutdown()
        {
            var e = _engine;
            _engine = null;
            try { e?.Dispose(); } catch { }
        }
    }
}

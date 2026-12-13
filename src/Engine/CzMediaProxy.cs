using System;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace OrangeJuiceMusic.Engine
{
    /// <summary>
    /// 媒体代理：封面图（带磁盘缓存 + 占位图降级）、音频与视频（Range 透传）。
    /// 必须代理而不是让前端直连：各音源图床/音频端都校验 Referer，直连会 403。
    /// </summary>
    internal sealed class CzMediaProxy
    {
        private static readonly HttpClient Http = new(new SocketsHttpHandler
        {
            AllowAutoRedirect = true,
            AutomaticDecompression = DecompressionMethods.None,
            ConnectTimeout = TimeSpan.FromSeconds(10),
            PooledConnectionLifetime = TimeSpan.FromMinutes(5),
            // 系统代理在长连接大文件上会中途断流（表现为播放卡住 / 502），直连更稳
            UseProxy = false
        })
        { Timeout = Timeout.InfiniteTimeSpan };

        /// <summary>图床白名单。漏一个域名会导致封面整片空白且页面不报错。</summary>
        private static readonly Regex ImgWhitelist = new(
            @"^https?://(?:[\w-]+\.)?(?:hdslb\.com|bilivideo\.com|bilibili\.com|music\.126\.net|gtimg\.cn|qqmusic\.qq\.com|qlogo\.cn|y\.qq\.com|qq\.com)/",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private static readonly Regex NcHost = new(@"126\.net", RegexOptions.IgnoreCase | RegexOptions.Compiled);
        private static readonly Regex QqHost = new(@"(gtimg|qlogo|qq)\.(cn|com)", RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private const string PlaceholderSvg =
            "<svg xmlns='http://www.w3.org/2000/svg' width='240' height='240'>" +
            "<rect width='240' height='240' fill='#241c17'/>" +
            "<circle cx='120' cy='120' r='46' fill='none' stroke='#7a6353' stroke-width='9'/>" +
            "<circle cx='120' cy='120' r='10' fill='#7a6353'/></svg>";

        private static readonly TimeSpan ImgTtl = TimeSpan.FromDays(7);

        /* ---------------- 封面图 ---------------- */

        public async Task ProxyImageAsync(CzResponse res, string target)
        {
            // URL 非法也返回占位图而非 400：前端 <img> 拿到错误响应会白屏
            if (string.IsNullOrEmpty(target) || !ImgWhitelist.IsMatch(target))
            {
                SendPlaceholder(res);
                return;
            }

            var cached = ReadCache(target, false);
            if (cached != null)
            {
                res.SetBytes(cached.Value.Buf, cached.Value.Type);
                res.SetHeader("Cache-Control", "public, max-age=86400");
                return;
            }

            try
            {
                var referer = NcHost.IsMatch(target) ? "https://music.163.com/"
                    : QqHost.IsMatch(target) ? "https://y.qq.com/"
                    : "https://www.bilibili.com/";

                using var req = new HttpRequestMessage(HttpMethod.Get, target);
                req.Headers.TryAddWithoutValidation("User-Agent", CzPaths.Ua);
                req.Headers.TryAddWithoutValidation("Referer", referer);

                using var resp = await Http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead);
                if (!resp.IsSuccessStatusCode)
                {
                    // 抓取失败 → 退回过期缓存，再没有才用占位图
                    var stale = ReadCache(target, true);
                    if (stale != null)
                    {
                        res.SetBytes(stale.Value.Buf, stale.Value.Type);
                        res.SetHeader("Cache-Control", "public, max-age=300");
                    }
                    else SendPlaceholder(res);
                    return;
                }

                var bytes = await resp.Content.ReadAsByteArrayAsync();
                var type = resp.Content.Headers.ContentType?.MediaType ?? "image/jpeg";
                WriteCache(target, bytes, type);
                res.SetBytes(bytes, type);
                res.SetHeader("Cache-Control", "public, max-age=86400");
            }
            catch
            {
                if (res.Started) return;
                var stale = ReadCache(target, true);
                if (stale != null)
                {
                    res.SetBytes(stale.Value.Buf, stale.Value.Type);
                    res.SetHeader("Cache-Control", "public, max-age=300");
                }
                else SendPlaceholder(res);
            }
        }

        private static void SendPlaceholder(CzResponse res)
        {
            res.SetBytes(System.Text.Encoding.UTF8.GetBytes(PlaceholderSvg), "image/svg+xml; charset=utf-8");
            res.SetHeader("Cache-Control", "public, max-age=300");
        }

        private static (byte[] Buf, string Type)? ReadCache(string url, bool allowStale)
        {
            try
            {
                var file = Path.Combine(CzPaths.ImgCacheDir, CzPaths.Md5Hex(url));
                var fi = new FileInfo(file);
                if (!fi.Exists) return null;
                if (!allowStale && DateTime.UtcNow - fi.LastWriteTimeUtc > ImgTtl) return null;

                var buf = File.ReadAllBytes(file);
                if (buf.Length == 0) return null;

                var type = "image/jpeg";
                try
                {
                    var t = File.ReadAllText(file + ".type").Trim();
                    if (!string.IsNullOrEmpty(t)) type = t;
                }
                catch { }
                return (buf, type);
            }
            catch { return null; }
        }

        private static void WriteCache(string url, byte[] buf, string type)
        {
            try
            {
                Directory.CreateDirectory(CzPaths.ImgCacheDir);
                var file = Path.Combine(CzPaths.ImgCacheDir, CzPaths.Md5Hex(url));
                File.WriteAllBytes(file, buf);
                File.WriteAllText(file + ".type", type ?? "image/jpeg");
            }
            catch { }
        }

        /* ---------------- 音频 / 视频 ---------------- */

        public async Task ProxyAudioAsync(CzRequest req, CzResponse res, CzStreamToken token)
        {
            var referer = token.Referer
                          ?? (token.Qq ? "https://y.qq.com/"
                              : token.Netease ? "https://music.163.com/"
                              : "https://www.bilibili.com/");
            await StreamAsync(req, res, token.Url, referer, "audio/mp4", "public, max-age=3600");
        }

        public async Task ProxyVideoAsync(CzRequest req, CzResponse res, CzStreamToken token)
        {
            await StreamAsync(req, res, token.Url, token.Referer ?? "https://www.bilibili.com/",
                token.Mime ?? "video/mp4", "no-store");
        }

        /// <summary>
        /// 通用流式转发。关键是背压：用 CopyToAsync 而不是无限制缓冲，
        /// 让下载速度跟着播放速度走，否则长音频会「一卡一卡」。
        /// 客户端断开（切歌/暂停/拖进度）时写 socket 会抛异常，
        /// finally 里释放上游流即等于取消请求，避免连接堆积占满连接池。
        /// </summary>
        private static async Task StreamAsync(CzRequest req, CzResponse res, string url,
            string referer, string defaultMime, string cacheControl)
        {
            HttpResponseMessage resp = null;
            Stream upstream = null;
            try
            {
                var msg = new HttpRequestMessage(HttpMethod.Get, url);
                msg.Headers.TryAddWithoutValidation("User-Agent", CzPaths.Ua);
                msg.Headers.TryAddWithoutValidation("Referer", referer);
                var range = req.Header("range");
                if (!string.IsNullOrEmpty(range)) msg.Headers.TryAddWithoutValidation("Range", range);

                resp = await Http.SendAsync(msg, HttpCompletionOption.ResponseHeadersRead);
                if (!resp.IsSuccessStatusCode && (int)resp.StatusCode != 206)
                {
                    res.SetText("音源请求失败 " + (int)resp.StatusCode, "text/plain; charset=utf-8", (int)resp.StatusCode);
                    return;
                }

                upstream = await resp.Content.ReadAsStreamAsync();

                res.Status = (int)resp.StatusCode == 206 ? 206 : 200;
                res.SetHeader("Content-Type", resp.Content.Headers.ContentType?.MediaType ?? defaultMime);
                res.SetHeader("Accept-Ranges", "bytes");
                res.SetHeader("Cache-Control", cacheControl);

                if (resp.Content.Headers.ContentLength.HasValue)
                {
                    res.ContentLength = resp.Content.Headers.ContentLength.Value;
                    res.SetHeader("Content-Length", res.ContentLength.Value.ToString());
                }
                if (resp.Content.Headers.ContentRange != null)
                    res.SetHeader("Content-Range", resp.Content.Headers.ContentRange.ToString());

                res.Body = upstream;
                res.Started = true;
            }
            catch (Exception ex)
            {
                if (!res.Started) res.SetText("音源代理失败: " + ex.Message, "text/plain; charset=utf-8", 502);
            }
        }
    }
}

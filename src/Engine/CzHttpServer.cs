using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace OrangeJuiceMusic.Engine
{
    /// <summary>
    /// 轻量 HTTP/1.1 服务器。
    /// 之所以不用 HttpListener：它对非管理员进程需要事先 netsh 注册 URL ACL，
    /// 用户装完第一次启动就会失败。TcpListener 纯 socket，免提权，且能精确控制 Range 流式响应。
    /// </summary>
    internal sealed class CzHttpServer : IDisposable
    {
        private readonly TcpListener _listener;
        private readonly Func<CzRequest, CzResponse, Task> _handler;
        private CancellationTokenSource _cts;
        private Task _acceptLoop;

        public int Port { get; private set; }

        public CzHttpServer(int port, Func<CzRequest, CzResponse, Task> handler)
        {
            _handler = handler;
            _listener = new TcpListener(IPAddress.Loopback, port);
        }

        public void Start()
        {
            _listener.Start();
            Port = ((IPEndPoint)_listener.LocalEndpoint).Port;
            _cts = new CancellationTokenSource();
            _acceptLoop = Task.Run(() => AcceptLoopAsync(_cts.Token));
        }

        private async Task AcceptLoopAsync(CancellationToken ct)
        {
            while (!ct.IsCancellationRequested)
            {
                TcpClient client;
                try { client = await _listener.AcceptTcpClientAsync(ct); }
                catch (OperationCanceledException) { break; }
                catch (ObjectDisposedException) { break; }
                catch (SocketException) { continue; }

                _ = Task.Run(() => ServeClientAsync(client, ct));
            }
        }

        private async Task ServeClientAsync(TcpClient client, CancellationToken ct)
        {
            using (client)
            {
                client.NoDelay = true;
                var stream = client.GetStream();
                try
                {
                    while (!ct.IsCancellationRequested)
                    {
                        var req = await ReadRequestAsync(stream, ct);
                        if (req == null) break;

                        var res = new CzResponse();
                        try
                        {
                            await _handler(req, res);
                        }
                        catch (Exception ex)
                        {
                            if (!res.Started)
                            {
                                res.Status = 500;
                                res.SetJson("{\"code\":-500,\"message\":" + Json.Str(ex.Message ?? "服务异常") + "}");
                            }
                        }

                        var keepAlive = req.KeepAlive && !res.CloseConnection;
                        try { await WriteResponseAsync(stream, res, keepAlive, ct); }
                        catch { break; }

                        if (!keepAlive) break;
                    }
                }
                catch { /* 客户端提前断开，静默 */ }
            }
        }

        /* ---------------- 请求解析 ---------------- */

        private static async Task<CzRequest> ReadRequestAsync(NetworkStream stream, CancellationToken ct)
        {
            var buf = new MemoryStream();
            var one = new byte[1];
            var line = new MemoryStream();

            // 逐行读到请求头结束（\r\n\r\n），头部体积上限 64KB
            while (buf.Length < 65536)
            {
                int n = await stream.ReadAsync(one, 0, 1, ct);
                if (n <= 0) return null;
                buf.WriteByte(one[0]);
                if (buf.Length >= 4)
                {
                    var a = buf.GetBuffer();
                    int len = (int)buf.Length;
                    if (a[len - 4] == 13 && a[len - 3] == 10 && a[len - 2] == 13 && a[len - 1] == 10) break;
                }
            }
            if (buf.Length < 4) return null;

            var headText = Encoding.UTF8.GetString(buf.GetBuffer(), 0, (int)buf.Length);
            var lines = headText.Split(new[] { "\r\n" }, StringSplitOptions.None);
            if (lines.Length == 0 || string.IsNullOrWhiteSpace(lines[0])) return null;

            var req = new CzRequest();
            var first = lines[0].Split(' ');
            if (first.Length < 2) return null;
            req.Method = first[0].ToUpperInvariant();
            var target = first[1];

            int qIdx = target.IndexOf('?');
            req.Path = Uri.UnescapeDataString(qIdx >= 0 ? target.Substring(0, qIdx) : target);
            req.RawQuery = qIdx >= 0 ? target.Substring(qIdx + 1) : "";
            req.ParseQuery();

            for (int i = 1; i < lines.Length; i++)
            {
                var l = lines[i];
                if (string.IsNullOrEmpty(l)) continue;
                int c = l.IndexOf(':');
                if (c <= 0) continue;
                req.Headers[l.Substring(0, c).Trim().ToLowerInvariant()] = l.Substring(c + 1).Trim();
            }

            req.KeepAlive = req.Header("connection") != null
                ? !req.Header("connection").Contains("close", StringComparison.OrdinalIgnoreCase)
                : true;

            // 读 body
            if (req.Headers.TryGetValue("content-length", out var clText)
                && long.TryParse(clText, out var cl) && cl > 0 && cl < 64L * 1024 * 1024)
            {
                var body = new byte[cl];
                int read = 0;
                while (read < cl)
                {
                    int n = await stream.ReadAsync(body, read, (int)cl - read, ct);
                    if (n <= 0) return null;
                    read += n;
                }
                req.Body = body;
            }
            else if (req.Headers.TryGetValue("transfer-encoding", out var te)
                     && te.Contains("chunked", StringComparison.OrdinalIgnoreCase))
            {
                req.Body = await ReadChunkedAsync(stream, ct);
            }

            return req;
        }

        private static async Task<byte[]> ReadChunkedAsync(NetworkStream stream, CancellationToken ct)
        {
            var outBuf = new MemoryStream();
            var lineBuf = new MemoryStream();
            var one = new byte[1];
            while (true)
            {
                lineBuf.SetLength(0);
                while (true)
                {
                    int n = await stream.ReadAsync(one, 0, 1, ct);
                    if (n <= 0) return outBuf.ToArray();
                    lineBuf.WriteByte(one[0]);
                    if (lineBuf.Length >= 2)
                    {
                        var a = lineBuf.GetBuffer();
                        int len = (int)lineBuf.Length;
                        if (a[len - 2] == 13 && a[len - 1] == 10) break;
                    }
                }
                var sizeText = Encoding.ASCII.GetString(lineBuf.ToArray()).Trim();
                int semi = sizeText.IndexOf(';');
                if (semi >= 0) sizeText = sizeText.Substring(0, semi);
                if (!int.TryParse(sizeText, System.Globalization.NumberStyles.HexNumber, null, out var size) || size <= 0) break;

                var chunk = new byte[size];
                int read = 0;
                while (read < size)
                {
                    int n = await stream.ReadAsync(chunk, read, size - read, ct);
                    if (n <= 0) return outBuf.ToArray();
                    read += n;
                }
                outBuf.Write(chunk, 0, size);

                // 丢弃块尾 CRLF
                await stream.ReadAsync(one, 0, 1, ct);
                await stream.ReadAsync(one, 0, 1, ct);
            }
            return outBuf.ToArray();
        }

        /* ---------------- 响应写出 ---------------- */

        private static async Task WriteResponseAsync(NetworkStream stream, CzResponse res, bool keepAlive, CancellationToken ct)
        {
            var head = new StringBuilder();
            head.Append("HTTP/1.1 ").Append(res.Status).Append(' ').Append(StatusText(res.Status)).Append("\r\n");

            long contentLength = res.ContentLength ?? -1;
            if (res.BodyBytes != null) contentLength = res.BodyBytes.Length;

            foreach (var kv in res.Headers)
                head.Append(kv.Key).Append(": ").Append(kv.Value).Append("\r\n");

            if (contentLength >= 0 && !res.Headers.ContainsKey("Content-Length"))
                head.Append("Content-Length: ").Append(contentLength).Append("\r\n");

            head.Append("Connection: ").Append(keepAlive ? "keep-alive" : "close").Append("\r\n");
            head.Append("\r\n");

            var headBytes = Encoding.UTF8.GetBytes(head.ToString());
            await stream.WriteAsync(headBytes, 0, headBytes.Length, ct);

            if (res.BodyBytes != null && res.BodyBytes.Length > 0)
            {
                await stream.WriteAsync(res.BodyBytes, 0, res.BodyBytes.Length, ct);
            }
            else if (res.Body != null)
            {
                var buffer = new byte[81920];
                try
                {
                    int n;
                    while ((n = await res.Body.ReadAsync(buffer, 0, buffer.Length, ct)) > 0)
                        await stream.WriteAsync(buffer, 0, n, ct);
                }
                finally
                {
                    try { res.Body.Dispose(); } catch { }
                }
            }
            await stream.FlushAsync(ct);
        }

        private static string StatusText(int code) => code switch
        {
            200 => "OK",
            204 => "No Content",
            206 => "Partial Content",
            301 => "Moved Permanently",
            302 => "Found",
            304 => "Not Modified",
            400 => "Bad Request",
            403 => "Forbidden",
            404 => "Not Found",
            416 => "Range Not Satisfiable",
            _ => "OK"
        };

        public void Dispose()
        {
            try { _cts?.Cancel(); } catch { }
            try { _listener.Stop(); } catch { }
            try { _cts?.Dispose(); } catch { }
        }
    }
}

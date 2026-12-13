using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net.Http;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json.Nodes;
using System.Threading;
using System.Threading.Tasks;
using OrangeJuiceMusic.Engine.Sources;

namespace OrangeJuiceMusic.Engine
{
    /// <summary>
    /// 后台浏览器桥：不用 Puppeteer/Electron，直接用 CDP 驱动系统自带的 Edge。
    ///
    /// 为什么需要它：云端音源对「非浏览器指纹」的扫码请求会回 8821（账号级风控），
    /// 直连接口取 unikey 常常直接被拦。改成在真实 Edge 的页面上下文里 fetch，
    /// 指纹与正常浏览器一致，才能过。登录态还存在独立的 profile 目录里，可跨进程复用。
    ///
    /// 与旧引擎 browser-bridge.js 一一对应：unikey / open / poll / read / close / clear / info
    /// / visibleLogin / silentLogin。
    /// </summary>
    internal sealed class BrowserBridge : IBrowserBridge
    {
        private const string Music = "https://music.163.com";

        private static readonly string[] BrowserCandidates =
        {
            @"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
            @"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
            @"C:\Program Files\Google\Chrome\Application\chrome.exe",
            @"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"
        };

        private static readonly HttpClient Http = new(new SocketsHttpHandler
        {
            ConnectTimeout = TimeSpan.FromSeconds(5),
            UseProxy = false
        })
        { Timeout = TimeSpan.FromSeconds(10) };

        private readonly object _lock = new();
        private Session _session;

        private static string ProfileDir => Path.Combine(CzPaths.DataDir, "edge-profile");

        private sealed class Session
        {
            public Process Proc;
            public Cdp Cdp;
            public string TargetId;
            public string SessionId;
            public bool Headless;
            public bool Closed;

            /// <summary>
            /// 不能用 Proc.HasExited 判存活：msedge.exe 起完会把活交给子进程，启动器随即退出，
            /// 用进程退出状态判断会把活着的浏览器当成死了（旧 JS 版同样只看「我们是否主动关过」）。
            /// </summary>
            public bool Alive => !Closed && Cdp != null && Cdp.IsOpen;
        }

        /* ================= 对外接口 ================= */

        public async Task<JsonObject> UnikeyAsync()
        {
            try
            {
                var s = await EnsureAsync(true);
                var key = await EvalAsync(s,
                    "(async()=>{try{const r=await fetch('" + Music + "/api/login/qrcode/unikey?type=1'," +
                    "{credentials:'include',headers:{Accept:'application/json'}});const j=await r.json();" +
                    "return (j&&j.unikey)||''}catch(e){return ''}})()");
                var k = key?.ToString() ?? "";
                return new JsonObject { ["ok"] = k.Length > 0, ["key"] = k };
            }
            catch (Exception ex)
            {
                return new JsonObject { ["ok"] = false, ["message"] = ex.Message };
            }
        }

        public async Task<JsonObject> OpenAsync(string key)
        {
            try
            {
                var s = await EnsureAsync(true);
                var url = Music + "/login?codekey=" + Uri.EscapeDataString(key ?? "");
                try { await s.Cdp.SendAsync("Page.navigate", new JsonObject { ["url"] = url }, s.SessionId); } catch { }
                return new JsonObject { ["ok"] = true };
            }
            catch (Exception ex)
            {
                return new JsonObject { ["ok"] = false, ["message"] = ex.Message };
            }
        }

        public async Task<JsonObject> PollAsync(string key)
        {
            try
            {
                var s = await EnsureAsync(true);
                // key 只允许安全字符，避免拼进 JS 时被注入
                var safe = System.Text.RegularExpressions.Regex.Replace(key ?? "", "[^A-Za-z0-9_-]", "");
                // ⚠️ key 值不能有多余空格：曾经拼成 "?key= <KEY>" 导致服务端解析不到 key，
                //    直接回 800（等同"二维码已过期"），扫码登录永远失败。
                var code = await EvalAsync(s,
                    "(async()=>{try{const r=await fetch('" + Music + "/api/login/qrcode/client/login?key=" +
                    "encodeURIComponent('" + safe + "')+'&type=1',{credentials:'include'," +
                    "headers:{Accept:'application/json'}});const j=await r.json();" +
                    "return (j&&typeof j.code==='number')?j.code:-1}catch(e){return -1}})()");
                var cookies = await GetAllCookiesAsync(s);
                return new JsonObject
                {
                    ["ok"] = true,
                    ["code"] = code == null ? -1 : (long)ToDouble(code),
                    ["cookies"] = cookies
                };
            }
            catch (Exception ex)
            {
                return new JsonObject { ["ok"] = false, ["message"] = ex.Message };
            }
        }

        public async Task<JsonObject> ReadAsync()
        {
            var s = await EnsureAsync(true);
            return await GetAllCookiesAsync(s);
        }

        public async Task CloseAsync()
        {
            var s = _session;
            if (s == null) return;
            try { if (!string.IsNullOrEmpty(s.TargetId)) await s.Cdp.SendAsync("Target.closeTarget", new JsonObject { ["targetId"] = s.TargetId }); } catch { }
            s.TargetId = null;
            s.SessionId = null;
        }

        public async Task ClearAsync()
        {
            await DisposeAsync();
            for (int i = 0; i < 6; i++)
            {
                try { Directory.Delete(ProfileDir, true); break; }
                catch { await Task.Delay(400); }
            }
        }

        public async Task<JsonObject> InfoAsync()
        {
            var s = _session;
            if (s == null || !s.Alive)
                return new JsonObject { ["alive"] = false };
            try
            {
                var map = string.IsNullOrEmpty(s.SessionId) ? new JsonObject() : await GetAllCookiesAsync(s);
                var url = "";
                try { url = (await EvalAsync(s, "location.href"))?.ToString() ?? ""; } catch { }
                var names = new JsonArray();
                foreach (var kv in map) names.Add(kv.Key);
                return new JsonObject { ["alive"] = true, ["url"] = url, ["cookies"] = names };
            }
            catch (Exception ex)
            {
                return new JsonObject { ["alive"] = false, ["message"] = ex.Message };
            }
        }

        /// <summary>可见窗口登录：用户自己输入账号密码，成功后取凭证并关窗</summary>
        public async Task<JsonObject> VisibleLoginAsync(int timeoutMs = 300000)
        {
            await DisposeAsync();
            Session s;
            try
            {
                s = await LaunchAsync(false, Music + "/#/login");
                lock (_lock) _session = s;

                // 可见模式下先附着到已有页面，避免多开一个标签
                try
                {
                    var targets = await s.Cdp.SendAsync("Target.getTargets", new JsonObject());
                    JsonNode page = null, any = null;
                    if (J.At(targets, "targetInfos") is JsonArray arr)
                        foreach (var t in arr)
                        {
                            if (J.Str(t, "type") != "page") continue;
                            any ??= t;
                            if (J.Str(t, "url").Contains("163.com", StringComparison.Ordinal)) { page = t; break; }
                        }
                    page ??= any;

                    if (page != null)
                    {
                        var sid = await s.Cdp.SendAsync("Target.attachToTarget", new JsonObject
                        {
                            ["targetId"] = J.Str(page, "targetId"),
                            ["flatten"] = true
                        });
                        s.TargetId = J.Str(page, "targetId");
                        s.SessionId = J.Str(sid, "sessionId");
                        try { await s.Cdp.SendAsync("Network.enable", new JsonObject(), s.SessionId); } catch { }
                    }
                    else await AttachPageAsync(s);
                }
                catch { await AttachPageAsync(s); }

                var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
                while (DateTime.UtcNow < deadline)
                {
                    await Task.Delay(800);
                    try
                    {
                        if (!s.Alive) return new JsonObject { ["ok"] = false, ["message"] = "登录窗口已关闭" };
                        var map = string.IsNullOrEmpty(s.SessionId) ? new JsonObject() : await GetAllCookiesAsync(s);
                        if (!string.IsNullOrEmpty(J.Str(map, "MUSIC_U")))
                        {
                            await DisposeAsync();
                            return new JsonObject { ["ok"] = true, ["cookies"] = map };
                        }
                    }
                    catch { }
                }
                await DisposeAsync();
                return new JsonObject { ["ok"] = false, ["message"] = "等待登录超时，请重试" };
            }
            catch (Exception ex)
            {
                await DisposeAsync();
                return new JsonObject { ["ok"] = false, ["message"] = ex.Message };
            }
        }

        /// <summary>静默登录：profile 目录里还留着登录态时直接取回，全程不弹窗</summary>
        public async Task<JsonObject> SilentLoginAsync()
        {
            try
            {
                var s = await EnsureAsync(true);
                try { await s.Cdp.SendAsync("Page.navigate", new JsonObject { ["url"] = Music + "/" }, s.SessionId); } catch { }
                for (int i = 0; i < 12; i++)
                {
                    await Task.Delay(300);
                    var map = await GetAllCookiesAsync(s);
                    if (!string.IsNullOrEmpty(J.Str(map, "MUSIC_U")))
                        return new JsonObject { ["ok"] = true, ["cookies"] = map };
                }
                var last = await GetAllCookiesAsync(s);
                return new JsonObject { ["ok"] = !string.IsNullOrEmpty(J.Str(last, "MUSIC_U")), ["cookies"] = last };
            }
            catch (Exception ex)
            {
                return new JsonObject { ["ok"] = false, ["message"] = ex.Message };
            }
        }

        /* ================= 浏览器生命周期 ================= */

        private static string FindBrowser()
        {
            foreach (var c in BrowserCandidates)
                if (File.Exists(c)) return c;
            return null;
        }

        /// <summary>
        /// 杀掉「命令行里带这个 profile 目录」的浏览器进程。
        ///
        /// 必须这么干的原因：msedge.exe 是启动器，直接把活交给子进程后自己退出，
        /// Proc.Kill 只能杀掉启动器；崩溃或强退后留下的子进程会一直占着 profile，
        /// 下一次启动就会静默失败（DevToolsActivePort 不再更新）。按命令行过滤最精确，
        /// 不会误伤用户正在用的浏览器。
        /// </summary>
        private static void KillProfileUsers(string profileDir)
        {
            try
            {
                using var searcher = new System.Management.ManagementObjectSearcher(
                    "SELECT ProcessId, CommandLine FROM Win32_Process WHERE Name='msedge.exe' OR Name='chrome.exe'");
                foreach (System.Management.ManagementBaseObject mo in searcher.Get())
                {
                    var cl = mo["CommandLine"] as string ?? "";
                    if (cl.Length == 0) continue;
                    if (cl.IndexOf(profileDir, StringComparison.OrdinalIgnoreCase) < 0) continue;
                    var pid = Convert.ToInt32(mo["ProcessId"]);
                    try { Process.GetProcessById(pid).Kill(true); } catch { }
                }
            }
            catch { }
        }

        private async Task<Session> LaunchAsync(bool headless, string url)
        {
            var exe = FindBrowser();
            if (exe == null) throw new Exception("未找到 Microsoft Edge 浏览器（云端音源登录需要）");

            Directory.CreateDirectory(ProfileDir);
            // 先清掉上一次可能残留的占位进程，否则新实例会把请求转交给它们然后自己退出
            KillProfileUsers(ProfileDir);

            var portFile = Path.Combine(ProfileDir, "DevToolsActivePort");
            try { if (File.Exists(portFile)) File.Delete(portFile); } catch { }

            var args = new List<string>
            {
                "--remote-debugging-port=0",
                "--user-data-dir=" + ProfileDir,
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-sync",
                "--disable-background-timer-throttling",
                "--disable-backgrounding-occluded-windows",
                "--disable-renderer-backgrounding",
                "--disable-features=CalculateNativeWinOcclusion,Translate"
            };
            if (headless) args.InsertRange(0, new[] { "--headless=new", "--disable-gpu", "--mute-audio" });
            args.Add(string.IsNullOrEmpty(url) ? "about:blank" : url);

            var psi = new ProcessStartInfo
            {
                FileName = exe,
                UseShellExecute = false,
                CreateNoWindow = headless,
                WorkingDirectory = Path.GetDirectoryName(exe)
            };
            foreach (var a in args) psi.ArgumentList.Add(a);

            var proc = Process.Start(psi);
            if (proc == null) throw new Exception("浏览器启动失败");

            int port = 0;
            for (int i = 0; i < 150; i++)
            {
                await Task.Delay(100);
                try
                {
                    var first = File.ReadAllLines(portFile);
                    if (first.Length > 0 && int.TryParse(first[0].Trim(), out var p) && p > 0) { port = p; break; }
                }
                catch { }
            }
            if (port == 0)
            {
                try { proc.Kill(true); } catch { }
                KillProfileUsers(ProfileDir);
                throw new Exception("浏览器调试端口启动失败");
            }

            string wsUrl = null;
            for (int i = 0; i < 80; i++)
            {
                try
                {
                    var txt = await Http.GetStringAsync("http://127.0.0.1:" + port + "/json/version");
                    wsUrl = J.Str(CloudHttp.ParseJson(txt), "webSocketDebuggerUrl");
                    if (!string.IsNullOrEmpty(wsUrl)) break;
                }
                catch { }
                await Task.Delay(150);
            }
            if (string.IsNullOrEmpty(wsUrl))
            {
                try { proc.Kill(true); } catch { }
                KillProfileUsers(ProfileDir);
                throw new Exception("浏览器调试接口未就绪");
            }

            var cdp = await Cdp.ConnectAsync(wsUrl);
            return new Session { Proc = proc, Cdp = cdp, Headless = headless };
        }

        private async Task DisposeAsync()
        {
            Session s;
            lock (_lock) { s = _session; _session = null; }
            if (s == null) return;
            await ShutdownAsync(s);
            await Task.Delay(250);
        }

        public void Dispose()
        {
            Session s;
            lock (_lock) { s = _session; _session = null; }
            if (s == null) return;
            ShutdownAsync(s).GetAwaiter().GetResult();
        }

        /// <summary>
        /// 关闭浏览器：先让 CDP 发 Browser.close（真正持有窗口的是子进程，直接 kill 启动器杀不掉），
        /// 再按进程树兜底 kill。顺序反了会留下占用 profile 的僵死进程，下次启动就再也起不来。
        /// </summary>
        private static async Task ShutdownAsync(Session s)
        {
            s.Closed = true;
            if (s.Cdp != null && s.Cdp.IsOpen)
            {
                try
                {
                    using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(3));
                    await s.Cdp.SendAsync("Browser.close", new JsonObject()).WaitAsync(cts.Token);
                }
                catch { }
            }
            try { s.Cdp?.Dispose(); } catch { }
            try { if (s.Proc != null && !s.Proc.HasExited) s.Proc.Kill(true); } catch { }
            // 启动器杀不掉子进程，按 profile 再清一遍，避免下次启动被占位
            KillProfileUsers(ProfileDir);
            // 端口文件留着会让下一次启动误读上一次的端口
            try
            {
                var pf = Path.Combine(ProfileDir, "DevToolsActivePort");
                if (File.Exists(pf)) File.Delete(pf);
            }
            catch { }
        }

        private async Task<Session> AttachPageAsync(Session s)
        {
            if (!string.IsNullOrEmpty(s.SessionId) && !string.IsNullOrEmpty(s.TargetId)) return s;

            var created = await s.Cdp.SendAsync("Target.createTarget", new JsonObject { ["url"] = Music + "/" });
            s.TargetId = J.Str(created, "targetId");

            var attached = await s.Cdp.SendAsync("Target.attachToTarget", new JsonObject
            {
                ["targetId"] = s.TargetId,
                ["flatten"] = true
            });
            s.SessionId = J.Str(attached, "sessionId");

            try { await s.Cdp.SendAsync("Page.enable", new JsonObject(), s.SessionId); } catch { }
            try { await s.Cdp.SendAsync("Network.enable", new JsonObject(), s.SessionId); } catch { }

            // 等页面 ready，最多 15 秒
            for (int i = 0; i < 60; i++)
            {
                await Task.Delay(250);
                try
                {
                    var st = (await EvalAsync(s, "document.readyState"))?.ToString();
                    if (st == "complete" || st == "interactive") break;
                }
                catch { }
            }
            return s;
        }

        private async Task<Session> EnsureAsync(bool headless)
        {
            Session s;
            lock (_lock) s = _session;

            if (s != null && s.Alive && s.Headless == headless)
                return await AttachPageAsync(s);

            await DisposeAsync();
            s = await LaunchAsync(headless, null);
            lock (_lock) _session = s;
            return await AttachPageAsync(s);
        }

        private static async Task<JsonNode> EvalAsync(Session s, string expr)
        {
            var r = await s.Cdp.SendAsync("Runtime.evaluate", new JsonObject
            {
                ["expression"] = expr,
                ["awaitPromise"] = true,
                ["returnByValue"] = true
            }, s.SessionId);

            if (J.At(r, "exceptionDetails") != null)
                throw new Exception(J.Str(r, "exceptionDetails.text", "页面脚本执行失败"));
            return J.At(r, "result.value");
        }

        private static async Task<JsonObject> GetAllCookiesAsync(Session s)
        {
            var map = new JsonObject();
            var r = await s.Cdp.SendAsync("Network.getAllCookies", new JsonObject(), s.SessionId);
            if (J.At(r, "cookies") is not JsonArray arr) return map;
            foreach (var c in arr)
            {
                var domain = J.Str(c, "domain");
                if (!domain.Contains("music.163.com", StringComparison.Ordinal)) continue;
                var name = J.Str(c, "name");
                if (name.Length == 0) continue;
                map[name] = J.Str(c, "value");
            }
            return map;
        }

        private static double ToDouble(JsonNode v)
        {
            try { return v == null ? -1 : double.Parse(v.ToJsonString().Trim('"'), System.Globalization.CultureInfo.InvariantCulture); }
            catch { return -1; }
        }

        /* ================= 极简 CDP 客户端 ================= */

        private sealed class Cdp : IDisposable
        {
            private readonly ClientWebSocket _ws = new();
            private readonly ConcurrentDictionary<int, TaskCompletionSource<JsonNode>> _pending = new();
            private int _seq;
            private Task _recv;

            public bool IsOpen => _ws.State == WebSocketState.Open;

            public static async Task<Cdp> ConnectAsync(string url)
            {
                var c = new Cdp();
                using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(15));
                try
                {
                    await c._ws.ConnectAsync(new Uri(url), cts.Token);
                }
                catch (Exception ex)
                {
                    throw new Exception("无法连接浏览器调试端口：" + ex.Message);
                }
                c._recv = Task.Run(c.ReceiveLoopAsync);
                return c;
            }

            public async Task<JsonNode> SendAsync(string method, JsonObject param, string sessionId = null)
            {
                var id = Interlocked.Increment(ref _seq);
                var msg = new JsonObject
                {
                    ["id"] = id,
                    ["method"] = method,
                    ["params"] = param ?? new JsonObject()
                };
                if (!string.IsNullOrEmpty(sessionId)) msg["sessionId"] = sessionId;

                var tcs = new TaskCompletionSource<JsonNode>(TaskCreationOptions.RunContinuationsAsynchronously);
                _pending[id] = tcs;

                var bytes = Encoding.UTF8.GetBytes(msg.ToJsonString());
                try
                {
                    await _ws.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, CancellationToken.None);
                }
                catch (Exception ex)
                {
                    _pending.TryRemove(id, out _);
                    throw new Exception("CDP 发送失败：" + ex.Message);
                }

                var done = await Task.WhenAny(tcs.Task, Task.Delay(20000));
                if (done != tcs.Task)
                {
                    _pending.TryRemove(id, out _);
                    throw new Exception("CDP 超时: " + method);
                }
                return await tcs.Task;
            }

            private async Task ReceiveLoopAsync()
            {
                var buf = new byte[16 * 1024];
                var sb = new MemoryStream();

                try
                {
                    while (_ws.State == WebSocketState.Open)
                    {
                        sb.SetLength(0);
                        WebSocketReceiveResult r;
                        do
                        {
                            r = await _ws.ReceiveAsync(new ArraySegment<byte>(buf), CancellationToken.None);
                            if (r.MessageType == WebSocketMessageType.Close)
                            {
                                FailAll("CDP 连接已关闭");
                                return;
                            }
                            sb.Write(buf, 0, r.Count);
                        } while (!r.EndOfMessage);

                        var text = Encoding.UTF8.GetString(sb.ToArray());
                        Dispatch(CloudHttp.ParseJson(text));
                    }
                }
                catch (Exception ex)
                {
                    FailAll("CDP 连接已关闭：" + ex.Message);
                }
            }

            private void Dispatch(JsonNode m)
            {
                var id = J.Num(m, "id", -1);
                if (id <= 0) return;   // 事件消息，忽略
                if (!_pending.TryRemove((int)id, out var tcs)) return;

                if (J.At(m, "error") != null)
                    tcs.TrySetException(new Exception(J.Str(m, "error.message", "CDP error")));
                else
                    tcs.TrySetResult(J.At(m, "result") ?? new JsonObject());
            }

            private void FailAll(string why)
            {
                foreach (var kv in _pending)
                    if (_pending.TryRemove(kv.Key, out var t)) t.TrySetException(new Exception(why));
            }

            public void Dispose()
            {
                try { _ws.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None).Wait(800); } catch { }
                try { _ws.Dispose(); } catch { }
                FailAll("已关闭");
            }
        }
    }
}

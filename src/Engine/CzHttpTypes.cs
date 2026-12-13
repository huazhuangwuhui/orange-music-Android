using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace OrangeJuiceMusic.Engine
{
    internal sealed class CzRequest
    {
        public string Method = "GET";
        public string Path = "/";
        public string RawQuery = "";
        public Dictionary<string, string> Query = new(StringComparer.OrdinalIgnoreCase);
        public Dictionary<string, string> Headers = new(StringComparer.OrdinalIgnoreCase);
        public byte[] Body;
        public bool KeepAlive = true;

        public string Header(string name) => Headers.TryGetValue(name, out var v) ? v : null;

        public string Q(string name) => Query.TryGetValue(name, out var v) ? v : null;

        public string Q(string name, string fallback) => Query.TryGetValue(name, out var v) && !string.IsNullOrEmpty(v) ? v : fallback;

        public int QInt(string name, int fallback)
        {
            var s = Q(name);
            return int.TryParse(s, out var v) ? v : fallback;
        }

        public double QDouble(string name, double fallback = 0)
        {
            var s = Q(name);
            return double.TryParse(s, System.Globalization.NumberStyles.Any,
                System.Globalization.CultureInfo.InvariantCulture, out var v) ? v : fallback;
        }

        public string BodyText => Body == null ? "" : Encoding.UTF8.GetString(Body);

        public JsonNode BodyJson()
        {
            try { return JsonNode.Parse(BodyText); } catch { return null; }
        }

        internal void ParseQuery()
        {
            if (string.IsNullOrEmpty(RawQuery)) return;
            foreach (var seg in RawQuery.Split('&'))
            {
                if (seg.Length == 0) continue;
                int i = seg.IndexOf('=');
                string k = i >= 0 ? seg.Substring(0, i) : seg;
                string v = i >= 0 ? seg.Substring(i + 1) : "";
                Query[Uri.UnescapeDataString(k)] = Uri.UnescapeDataString(v.Replace('+', ' '));
            }
        }
    }

    internal sealed class CzResponse
    {
        public int Status = 200;
        public Dictionary<string, string> Headers = new(StringComparer.OrdinalIgnoreCase);
        public byte[] BodyBytes;
        public Stream Body;
        public long? ContentLength;
        public bool CloseConnection;
        public bool Started { get; set; }

        public void SetHeader(string name, string value) => Headers[name] = value;

        public void SetJson(string json, int status = 200)
        {
            Status = status;
            BodyBytes = Encoding.UTF8.GetBytes(json);
            Headers["Content-Type"] = "application/json; charset=utf-8";
            Headers["Cache-Control"] = "no-store";
            Started = true;
        }

        public void SetJson(JsonNode node, int status = 200) => SetJson(node?.ToJsonString() ?? "{}", status);

        public void SetText(string text, string contentType = "text/plain; charset=utf-8", int status = 200)
        {
            Status = status;
            BodyBytes = Encoding.UTF8.GetBytes(text);
            Headers["Content-Type"] = contentType;
            Started = true;
        }

        public void SetBytes(byte[] data, string contentType, int status = 200)
        {
            Status = status;
            BodyBytes = data;
            Headers["Content-Type"] = contentType;
            Started = true;
        }

        public void NotFound(string message = "Not Found")
        {
            SetText(message, "text/plain; charset=utf-8", 404);
        }

        public void Error(string message, int status = 500)
        {
            SetJson("{\"code\":-1,\"message\":" + Json.Str(message ?? "服务异常") + "}", status);
        }

        /// <summary>流式响应：直接把上游流接到 socket，用于音频/视频/图片代理</summary>
        public void SetStream(Stream stream, string contentType, long contentLength = -1, int status = 200)
        {
            Status = status;
            Body = stream;
            ContentLength = contentLength >= 0 ? contentLength : null;
            Headers["Content-Type"] = contentType;
            Started = true;
        }
    }

    internal static class Json
    {
        private static readonly JsonSerializerOptions Opt = new()
        {
            Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
            WriteIndented = false
        };

        public static string Str(string s)
        {
            if (s == null) return "null";
            return JsonSerializer.Serialize(s, Opt);
        }

        public static string Serialize(object o) => JsonSerializer.Serialize(o, Opt);

        public static JsonNode Parse(string json)
        {
            try { return JsonNode.Parse(json); } catch { return null; }
        }

        public static string GetString(JsonNode node, string path, string fallback = "")
        {
            try
            {
                var cur = node;
                foreach (var seg in path.Split('.'))
                {
                    if (cur == null) return fallback;
                    cur = cur[seg];
                }
                if (cur == null) return fallback;
                var v = cur.GetValue<object>();
                return v?.ToString() ?? fallback;
            }
            catch { return fallback; }
        }

        public static long GetLong(JsonNode node, string path, long fallback = 0)
        {
            var s = GetString(node, path, null);
            return long.TryParse(s, out var v) ? v : fallback;
        }
    }
}

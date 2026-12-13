using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text.RegularExpressions;
using System.Text.Json.Nodes;

namespace OrangeJuiceMusic.Engine.Sources
{
    /// <summary>
    /// 歌词解析：LRC（行级）、YRC（逐字）、TTML（逐字，Apple 风格）。
    /// 逐行对齐旧引擎，偏移量/时长单位差异都在这里处理干净。
    /// </summary>
    internal static class LyricParsers
    {
        private static readonly Regex LrcLine = new(@"^\[(\d{1,3}):(\d{2}(?:\.\d{1,3})?)\](.*)$", RegexOptions.Compiled);
        private static readonly Regex YrcLine = new(@"^\[(\d+),(\d+)\](.*)$", RegexOptions.Compiled);
        private static readonly Regex YrcWord = new(@"\((\d+),(\d+),(?:\d+)\)([^(]*)", RegexOptions.Compiled);

        public sealed class Parsed
        {
            public string Type = "";
            public JsonArray Lines = new();
            public bool Empty => Lines.Count == 0;
        }

        /* ---------------- LRC ---------------- */

        public static Parsed ParseLrc(string text, string transText)
        {
            var trans = new Dictionary<string, string>();
            foreach (var l in Split(text: transText)) CollectTransLine(l, trans);

            var items = new List<(double t, string text, string tr)>();
            foreach (var l in Split(text))
            {
                var m = LrcLine.Match(l);
                if (!m.Success) continue;
                double t = int.Parse(m.Groups[1].Value, CultureInfo.InvariantCulture) * 60
                           + double.Parse(m.Groups[2].Value, CultureInfo.InvariantCulture);
                var txt = m.Groups[3].Value.Trim();
                if (txt.Length == 0) continue;
                items.Add((t, txt, trans.TryGetValue(J.Fixed2(t), out var tr) ? tr : ""));
            }

            var lines = new JsonArray();
            for (int i = 0; i < items.Count; i++)
            {
                double end = i + 1 < items.Count ? items[i + 1].t : items[i].t + 5;
                var words = new JsonArray { Word(items[i].t, items[i].text) };
                lines.Add(Line(items[i].t, end, items[i].text, words, items[i].tr));
            }
            return new Parsed { Type = "lrc", Lines = lines };
        }

        /* ---------------- YRC（逐字） ---------------- */

        public static Parsed ParseYrc(string text, string transText)
        {
            var trans = new Dictionary<string, string>();
            foreach (var l in Split(text: transText)) CollectTransLine(l, trans);

            var lines = new JsonArray();
            foreach (var raw in Split(text))
            {
                var l = raw.Trim();
                if (l.Length == 0) continue;

                var m = YrcLine.Match(l);
                if (m.Success)
                {
                    double t = long.Parse(m.Groups[1].Value, CultureInfo.InvariantCulture) / 1000.0;
                    double dur = long.Parse(m.Groups[2].Value, CultureInfo.InvariantCulture) / 1000.0;
                    var body = m.Groups[3].Value;
                    var words = new JsonArray();

                    foreach (Match wm in YrcWord.Matches(body))
                    {
                        double wt = long.Parse(wm.Groups[1].Value, CultureInfo.InvariantCulture) / 1000.0;
                        // 旧引擎实测：字时长多为厘秒，但也有按毫秒给的情况，按量级判断
                        double raw2 = long.Parse(wm.Groups[2].Value, CultureInfo.InvariantCulture) / 100.0;
                        double wordDur = raw2 > 5 ? raw2 / 1000.0 : raw2;
                        var txt = wm.Groups[3].Value.Trim();
                        if (txt.Length > 0) words.Add(Word(wt, txt, wordDur > 0 ? wordDur : 0.3));
                    }

                    if (words.Count == 0)
                    {
                        var plain = Regex.Replace(body, @"\([^)]*\)", "").Trim();
                        if (plain.Length > 0) words.Add(Word(t, plain, dur));
                    }

                    if (words.Count > 0)
                    {
                        var joined = JoinWords(words);
                        lines.Add(Line(t, t + dur, joined, words, trans.TryGetValue(J.Fixed2(t), out var tr) ? tr : ""));
                    }
                    continue;
                }

                // JSON 行形式：{"t":ms,"c":[{"tx":"字","tr":[相对偏移ms,时长ms]}]}
                if (l.StartsWith("{"))
                {
                    try
                    {
                        var o = JsonNode.Parse(l);
                        double t = J.Dbl(o, "t") / 1000.0;
                        var words = new JsonArray();
                        if (J.At(o, "c") is JsonArray cs)
                        {
                            foreach (var c in cs)
                            {
                                var tx = J.Str(c, "tx");
                                if (string.IsNullOrEmpty(tx)) continue;
                                double rel = J.Dbl(c, "tr.0") / 1000.0;
                                double dur = J.Dbl(c, "tr.1") / 1000.0;
                                words.Add(Word(t + rel, tx, dur > 0 ? dur : 0.2));
                            }
                        }
                        if (words.Count > 0)
                        {
                            var joined = JoinWords(words);
                            lines.Add(Line(t, t + 4, joined, words, trans.TryGetValue(J.Fixed2(t), out var tr) ? tr : ""));
                        }
                    }
                    catch { }
                }
            }

            return new Parsed { Type = "yrc", Lines = SortByTime(lines) };
        }

        /* ---------------- TTML ---------------- */

        public static Parsed ParseTtml(string text)
        {
            var lines = new JsonArray();
            var bodyMatch = Regex.Match(text ?? "", @"<body[\s\S]*?>([\s\S]*?)</body>", RegexOptions.IgnoreCase);
            var scope = bodyMatch.Success ? bodyMatch.Groups[1].Value : (text ?? "");

            foreach (Match pm in Regex.Matches(scope, @"<p\b([^>]*)>([\s\S]*?)</p>", RegexOptions.IgnoreCase))
            {
                var attrs = pm.Groups[1].Value;
                var inner = pm.Groups[2].Value;
                double t = ToSec(Attr(attrs, "begin"));
                double dur = ToSec(Attr(attrs, "dur"));
                if (dur <= 0) dur = 4;

                var words = new JsonArray();
                var spans = Regex.Matches(inner, @"<span\b([^>]*)>([\s\S]*?)</span>", RegexOptions.IgnoreCase);
                foreach (Match sm in spans)
                {
                    double st = ToSec(Attr(sm.Groups[1].Value, "begin"));
                    double sd = ToSec(Attr(sm.Groups[1].Value, "dur"));
                    if (sd <= 0) sd = 0.3;
                    var txt = Regex.Replace(sm.Groups[2].Value, @"<[^>]*>", "").Trim();
                    if (txt.Length > 0) words.Add(Word(st, txt, sd));
                }

                if (words.Count == 0)
                {
                    var txt = Regex.Replace(inner, @"<[^>]*>", "").Trim();
                    if (txt.Length > 0) words.Add(Word(t, txt, dur));
                }

                if (words.Count > 0)
                    lines.Add(Line(t, t + dur, JoinWords(words), words, ""));
            }

            return new Parsed { Type = "ttml", Lines = SortByTime(lines) };
        }

        private static string Attr(string attrs, string name)
        {
            var m = Regex.Match(attrs ?? "", name + "=\"([^\"]+)\"", RegexOptions.IgnoreCase);
            return m.Success ? m.Groups[1].Value : "";
        }

        private static double ToSec(string s)
        {
            if (string.IsNullOrWhiteSpace(s)) return 0;
            s = s.Trim();
            if (Regex.IsMatch(s, @"^\d+(\.\d+)?s$"))
                return double.Parse(s.TrimEnd('s'), CultureInfo.InvariantCulture);
            var parts = s.Split(':');
            double.TryParse(parts[parts.Length - 1], NumberStyles.Any, CultureInfo.InvariantCulture, out var last);
            if (parts.Length == 3)
            {
                double h = 0, m = 0;
                double.TryParse(parts[0], NumberStyles.Any, CultureInfo.InvariantCulture, out h);
                double.TryParse(parts[1], NumberStyles.Any, CultureInfo.InvariantCulture, out m);
                return h * 3600 + m * 60 + last;
            }
            if (parts.Length == 2)
            {
                double m = 0;
                double.TryParse(parts[0], NumberStyles.Any, CultureInfo.InvariantCulture, out m);
                return m * 60 + last;
            }
            return last;
        }

        /* ---------------- 选取 ---------------- */

        /// <summary>优先级：TTML（逐字最准）→ YRC（逐字）→ LRC（行级）</summary>
        public static Parsed Pick(JsonNode d)
        {
            var lrc = J.Str(d, "lrc.lyric");
            var yrc = J.Str(d, "yrc.lyric");
            var ttml = J.Str(d, "ttml.lyric");
            if (string.IsNullOrEmpty(ttml)) ttml = J.Str(d, "lyric.ttml");
            var trans = J.Str(d, "tlyric.lyric");

            if (!string.IsNullOrEmpty(ttml))
            {
                var p = ParseTtml(ttml);
                if (!p.Empty) return p;
            }
            if (!string.IsNullOrEmpty(yrc))
            {
                var p = ParseYrc(yrc, trans);
                if (!p.Empty) return p;
            }
            if (!string.IsNullOrEmpty(lrc))
            {
                var p = ParseLrc(lrc, trans);
                if (!p.Empty) return p;
            }
            return new Parsed { Type = "", Lines = new JsonArray() };
        }

        /* ---------------- 内部 ---------------- */

        private static IEnumerable<string> Split(string text) =>
            Regex.Split(text ?? "", @"\r?\n");

        private static void CollectTransLine(string l, Dictionary<string, string> trans)
        {
            var m = LrcLine.Match(l ?? "");
            if (!m.Success) return;
            double t = int.Parse(m.Groups[1].Value, CultureInfo.InvariantCulture) * 60
                       + double.Parse(m.Groups[2].Value, CultureInfo.InvariantCulture);
            trans[J.Fixed2(t)] = m.Groups[3].Value.Trim();
        }

        private static JsonObject Word(double t, string text, double dur = -1)
        {
            var o = new JsonObject { ["t"] = Round(t), ["text"] = text ?? "" };
            if (dur >= 0) o["dur"] = Round(dur);
            return o;
        }

        private static JsonObject Line(double t, double end, string text, JsonArray words, string trans)
        {
            return new JsonObject
            {
                ["t"] = Round(t),
                ["end"] = Round(end),
                ["text"] = text ?? "",
                ["words"] = words,
                ["trans"] = trans ?? ""
            };
        }

        private static double Round(double v) => Math.Round(v, 3);

        private static string JoinWords(JsonArray words)
        {
            var sb = new System.Text.StringBuilder();
            foreach (var w in words) sb.Append(J.Str(w, "text"));
            return sb.ToString();
        }

        private static JsonArray SortByTime(JsonArray lines)
        {
            var list = new List<JsonNode>();
            foreach (var l in lines) if (l != null) list.Add(l);
            list.Sort((a, b) => J.Dbl(a, "t").CompareTo(J.Dbl(b, "t")));
            // 必须克隆：原节点已挂在 lines 上，直接加入新数组会抛 "already has a parent"
            var outArr = new JsonArray();
            foreach (var l in list) outArr.Add(l.DeepClone());
            return outArr;
        }
    }
}

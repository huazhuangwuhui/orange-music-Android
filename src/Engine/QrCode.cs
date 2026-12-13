using System;
using System.Collections.Generic;
using System.Text;

namespace OrangeJuiceMusic.Engine
{
    /// <summary>
    /// 极简二维码生成器（字节模式，纠错等级 M，版本 1~10）。
    /// 旧引擎用的是 npm 的 qrcode 包，删掉 node 之后必须自己出码。
    /// 正确性用 tools/qr-proof 与 npm 版逐位比对（见该目录说明）。
    /// </summary>
    internal static class QrCode
    {
        /* ---- 版本表（纠错等级 M）：每版本的数据码字数与分块结构 ---- */
        private static readonly int[] EcPerBlock = { 0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26 };
        private static readonly int[][] BlockData =
        {
            null,
            new[] { 16 },
            new[] { 28 },
            new[] { 44 },
            new[] { 32, 32 },
            new[] { 43, 43 },
            new[] { 27, 27, 27, 27 },
            new[] { 31, 31, 31, 31 },
            new[] { 38, 38, 39, 39 },
            new[] { 36, 36, 36, 37, 37 },
            new[] { 43, 43, 43, 43, 44 }
        };

        private static readonly int[][] AlignCenters =
        {
            null,
            new int[0],
            new[] { 6, 18 },
            new[] { 6, 22 },
            new[] { 6, 26 },
            new[] { 6, 30 },
            new[] { 6, 34 },
            new[] { 6, 22, 38 },
            new[] { 6, 24, 42 },
            new[] { 6, 26, 46 },
            new[] { 6, 28, 50 }
        };

        public static string DataUrl(string text, int pixelSize)
        {
            var svg = Svg(text, pixelSize);
            return "data:image/svg+xml;base64," + Convert.ToBase64String(Encoding.UTF8.GetBytes(svg));
        }

        public static string Svg(string text, int pixelSize)
        {
            var m = Encode(text, -1);
            int n = m.GetLength(0);
            int quiet = 4;
            int total = n + quiet * 2;

            var sb = new StringBuilder();
            sb.Append("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"").Append(pixelSize)
              .Append("\" height=\"").Append(pixelSize)
              .Append("\" viewBox=\"0 0 ").Append(total).Append(' ').Append(total)
              .Append("\" shape-rendering=\"crispEdges\">");
            sb.Append("<rect width=\"").Append(total).Append("\" height=\"").Append(total).Append("\" fill=\"#ffffff\"/>");
            sb.Append("<path fill=\"#16161a\" d=\"");
            for (int y = 0; y < n; y++)
                for (int x = 0; x < n; x++)
                {
                    if (!m[y, x]) continue;
                    sb.Append('M').Append(x + quiet).Append(' ').Append(y + quiet).Append("h1v1h-1z");
                }
            sb.Append("\"/></svg>");
            return sb.ToString();
        }

        /// <summary>生成模块矩阵。forcedMask 传 -1 表示自动按罚分选最优。</summary>
        public static bool[,] Encode(string text, int forcedMask)
        {
            var data = Encoding.UTF8.GetBytes(text ?? "");

            int version = 0;
            for (int v = 1; v <= 10; v++)
            {
                int countBits = v <= 9 ? 8 : 16;
                int capacityBits = DataCodewords(v) * 8;
                if (4 + countBits + data.Length * 8 <= capacityBits) { version = v; break; }
            }
            if (version == 0) throw new ArgumentException("内容过长，超出二维码容量");

            var bits = new List<bool>();
            AppendBits(bits, 0x4, 4);                                  // 字节模式
            AppendBits(bits, data.Length, version <= 9 ? 8 : 16);      // 字符数
            foreach (var b in data) AppendBits(bits, b, 8);

            int capacity = DataCodewords(version) * 8;
            int term = Math.Min(4, capacity - bits.Count);
            for (int i = 0; i < term; i++) bits.Add(false);
            while (bits.Count % 8 != 0) bits.Add(false);

            int dataBytes = capacity / 8;
            var bytes = new byte[dataBytes];
            for (int i = 0; i < bits.Count / 8; i++)
            {
                int v = 0;
                for (int j = 0; j < 8; j++) if (bits[i * 8 + j]) v |= 1 << (7 - j);
                bytes[i] = (byte)v;
            }
            // 填充字节交替 0xEC / 0x11
            int padIdx = 0;
            for (int i = bits.Count / 8; i < dataBytes; i++)
                bytes[i] = (byte)(padIdx++ % 2 == 0 ? 0xEC : 0x11);

            var codewords = Interleave(version, bytes);
            int size = 17 + version * 4;
            var matrix = new bool[size, size];
            var isFunction = new bool[size, size];

            PlaceFunctionPatterns(matrix, isFunction, version, size);
            PlaceData(matrix, isFunction, codewords, size);

            int mask = forcedMask;
            if (mask < 0)
            {
                int best = 0; long bestScore = long.MaxValue;
                for (int m = 0; m < 8; m++)
                {
                    ApplyMask(matrix, isFunction, m, size);
                    PlaceFormat(matrix, m, size);
                    var sc = Penalty(matrix, size);
                    if (sc < bestScore) { bestScore = sc; best = m; }
                    ApplyMask(matrix, isFunction, m, size);   // 异或可逆，还原
                }
                mask = best;
            }

            ApplyMask(matrix, isFunction, mask, size);
            PlaceFormat(matrix, mask, size);
            return matrix;
        }

        private static int DataCodewords(int version)
        {
            int sum = 0;
            foreach (var b in BlockData[version]) sum += b;
            return sum;
        }

        private static void AppendBits(List<bool> bits, int value, int len)
        {
            for (int i = len - 1; i >= 0; i--) bits.Add(((value >> i) & 1) == 1);
        }

        /* ---------------- 纠错与交织 ---------------- */

        private static byte[] Interleave(int version, byte[] data)
        {
            var blockSizes = BlockData[version];
            int ecCount = EcPerBlock[version];
            int blockCount = blockSizes.Length;

            var dataBlocks = new List<byte[]>();
            var ecBlocks = new List<byte[]>();
            int offset = 0;

            foreach (var sizeInBlock in blockSizes)
            {
                var block = new byte[sizeInBlock];
                Array.Copy(data, offset, block, 0, sizeInBlock);
                offset += sizeInBlock;
                dataBlocks.Add(block);
                ecBlocks.Add(ReedSolomon(block, ecCount));
            }

            var result = new List<byte>();
            int maxData = 0;
            foreach (var b in blockSizes) if (b > maxData) maxData = b;

            for (int i = 0; i < maxData; i++)
                foreach (var b in dataBlocks)
                    if (i < b.Length) result.Add(b[i]);

            for (int i = 0; i < ecCount; i++)
                foreach (var b in ecBlocks)
                    result.Add(b[i]);

            return result.ToArray();
        }

        private static byte[] ReedSolomon(byte[] data, int ecCount)
        {
            var gen = GeneratorPoly(ecCount);
            var res = new byte[ecCount];
            foreach (var b in data)
            {
                int factor = (b ^ res[0]) & 0xFF;
                for (int i = 0; i < ecCount - 1; i++)
                    res[i] = (byte)(res[i + 1] ^ GfMul(gen[i], factor));
                res[ecCount - 1] = (byte)GfMul(gen[ecCount - 1], factor);
            }
            return res;
        }

        private static byte[] GeneratorPoly(int degree)
        {
            var result = new byte[degree];
            result[degree - 1] = 1;
            byte root = 1;
            for (int i = 0; i < degree; i++)
            {
                for (int j = 0; j < degree; j++)
                {
                    result[j] = (byte)GfMul(result[j], root);
                    if (j + 1 < degree) result[j] ^= result[j + 1];
                }
                root = (byte)GfMul(root, 0x02);
            }
            return result;
        }

        private static int GfMul(int a, int b)
        {
            int z = 0;
            for (int i = 7; i >= 0; i--)
            {
                z = (z << 1) ^ ((z >> 7) * 0x11D);
                z ^= ((b >> i) & 1) * a;
            }
            return z & 0xFF;
        }

        /* ---------------- 功能图形 ---------------- */

        private static void PlaceFunctionPatterns(bool[,] m, bool[,] f, int version, int size)
        {
            // 三个定位图形 + 分隔带（分隔带用 TrySet，允许落在边界外）
            FinderAt(m, f, 0, 0, size);
            FinderAt(m, f, 0, size - 7, size);
            FinderAt(m, f, size - 7, 0, size);

            // 定时图形
            for (int i = 8; i < size - 8; i++)
            {
                bool dark = i % 2 == 0;
                Set(m, f, 6, i, dark);
                Set(m, f, i, 6, dark);
            }

            // 校正图形
            var centers = AlignCenters[version];
            foreach (var cy in centers)
                foreach (var cx in centers)
                {
                    if ((cy <= 8 && cx <= 8) || (cy <= 8 && cx >= size - 9) || (cy >= size - 9 && cx <= 8)) continue;
                    for (int dy = -2; dy <= 2; dy++)
                        for (int dx = -2; dx <= 2; dx++)
                        {
                            bool dark = Math.Max(Math.Abs(dy), Math.Abs(dx)) != 1;
                            Set(m, f, cy + dy, cx + dx, dark);
                        }
                }

            // 固定的深色模块
            Set(m, f, size - 8, 8, true);

            // 预留格式信息区
            for (int i = 0; i < 9; i++)
            {
                Reserve(f, 8, i, size);
                Reserve(f, i, 8, size);
            }
            for (int i = 0; i < 8; i++)
            {
                Reserve(f, 8, size - 1 - i, size);
                Reserve(f, size - 1 - i, 8, size);
            }

            // 版本信息区（版本 7 起）
            if (version >= 7)
            {
                int bits = VersionBits(version);
                for (int i = 0; i < 18; i++)
                {
                    bool bit = GetBit(bits, i);
                    m[size - 11 + i % 3, i / 3] = bit;
                    m[i / 3, size - 11 + i % 3] = bit;
                }
                for (int i = 0; i < 6; i++)
                    for (int j = 0; j < 3; j++)
                    {
                        Reserve(f, size - 11 + j, i, size);
                        Reserve(f, i, size - 11 + j, size);
                    }
            }
        }

        private static int VersionBits(int version)
        {
            int rem = version;
            for (int i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >> 11) * 0x1F25);
            return (version << 12) | (rem & 0xFFF);
        }

        private static void FinderAt(bool[,] m, bool[,] f, int row, int col, int size)
        {
            for (int dy = 0; dy < 7; dy++)
                for (int dx = 0; dx < 7; dx++)
                {
                    bool dark = InFinder(dy, dx);
                    Set(m, f, row + dy, col + dx, dark);
                }
            // 分隔带（白）
            for (int i = 0; i < 8; i++)
            {
                TrySet(m, f, row - 1, col + i, false);
                TrySet(m, f, row + 7, col + i, false);
                TrySet(m, f, row + i, col - 1, false);
                TrySet(m, f, row + i, col + 7, false);
            }
        }

        private static bool InFinder(int r, int c)
        {
            if (r == 0 || r == 6 || c == 0 || c == 6) return true;
            return r >= 2 && r <= 4 && c >= 2 && c <= 4;
        }

        private static void Set(bool[,] m, bool[,] f, int r, int c, bool value)
        {
            if (r < 0 || c < 0 || r >= m.GetLength(0) || c >= m.GetLength(0)) return;
            m[r, c] = value;
            f[r, c] = true;
        }

        private static void TrySet(bool[,] m, bool[,] f, int r, int c, bool value)
        {
            if (r < 0 || c < 0 || r >= m.GetLength(0) || c >= m.GetLength(0)) return;
            m[r, c] = value;
            f[r, c] = true;
        }

        private static void Reserve(bool[,] f, int r, int c, int size)
        {
            if (r < 0 || c < 0 || r >= size || c >= size) return;
            f[r, c] = true;
        }

        /* ---------------- 数据放置 ---------------- */

        private static void PlaceData(bool[,] m, bool[,] f, byte[] codewords, int size)
        {
            int bitIndex = 0;
            int totalBits = codewords.Length * 8;

            for (int right = size - 1; right >= 1; right -= 2)
            {
                if (right == 6) right = 5;   // 跳过定时列
                for (int vert = 0; vert < size; vert++)
                {
                    for (int j = 0; j < 2; j++)
                    {
                        int x = right - j;
                        bool upward = ((right + 1) & 2) == 0;
                        int y = upward ? size - 1 - vert : vert;
                        if (f[y, x]) continue;
                        bool dark = false;
                        if (bitIndex < totalBits)
                        {
                            dark = ((codewords[bitIndex >> 3] >> (7 - (bitIndex & 7))) & 1) != 0;
                            bitIndex++;
                        }
                        m[y, x] = dark;
                    }
                }
            }
        }

        /* ---------------- 掩码与格式信息 ---------------- */

        private static void ApplyMask(bool[,] m, bool[,] f, int mask, int size)
        {
            for (int y = 0; y < size; y++)
                for (int x = 0; x < size; x++)
                {
                    if (f[y, x]) continue;
                    bool invert = mask switch
                    {
                        0 => (y + x) % 2 == 0,
                        1 => y % 2 == 0,
                        2 => x % 3 == 0,
                        3 => (y + x) % 3 == 0,
                        4 => (y / 2 + x / 3) % 2 == 0,
                        5 => (y * x) % 2 + (y * x) % 3 == 0,
                        6 => ((y * x) % 2 + (y * x) % 3) % 2 == 0,
                        7 => ((y + x) % 2 + (y * x) % 3) % 2 == 0,
                        _ => false
                    };
                    if (invert) m[y, x] = !m[y, x];
                }
        }

        private static void PlaceFormat(bool[,] m, int mask, int size)
        {
            // 纠错等级 M = 00，格式信息 5 位 = 等级(2) + 掩码(3)
            int data = (0 << 3) | mask;
            int rem = data;
            for (int i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >> 9) * 0x537);
            int bits = ((data << 10) | rem) ^ 0x5412;

            // 第一份：左上角围绕定位图形，第二份：右上/左下补位
            // 注意矩阵是 [行, 列]
            for (int i = 0; i <= 5; i++) m[i, 8] = GetBit(bits, i);
            m[7, 8] = GetBit(bits, 6);
            m[8, 8] = GetBit(bits, 7);
            m[8, 7] = GetBit(bits, 8);
            for (int i = 9; i < 15; i++) m[8, 14 - i] = GetBit(bits, i);

            for (int i = 0; i < 8; i++) m[8, size - 1 - i] = GetBit(bits, i);
            for (int i = 8; i < 15; i++) m[size - 15 + i, 8] = GetBit(bits, i);
            m[size - 8, 8] = true;   // 固定深色模块
        }

        private static bool GetBit(int value, int index) => ((value >> index) & 1) != 0;

        /* ---------------- 罚分（选最优掩码） ---------------- */

        private static long Penalty(bool[,] m, int size)
        {
            long score = 0;

            // 规则 1：同色连续 5 个以上
            for (int y = 0; y < size; y++)
            {
                int run = 1;
                for (int x = 1; x < size; x++)
                {
                    if (m[y, x] == m[y, x - 1]) run++;
                    else { if (run >= 5) score += 3 + (run - 5); run = 1; }
                }
                if (run >= 5) score += 3 + (run - 5);
            }
            for (int x = 0; x < size; x++)
            {
                int run = 1;
                for (int y = 1; y < size; y++)
                {
                    if (m[y, x] == m[y - 1, x]) run++;
                    else { if (run >= 5) score += 3 + (run - 5); run = 1; }
                }
                if (run >= 5) score += 3 + (run - 5);
            }

            // 规则 2：2x2 同色块
            for (int y = 0; y < size - 1; y++)
                for (int x = 0; x < size - 1; x++)
                {
                    bool v = m[y, x];
                    if (v == m[y, x + 1] && v == m[y + 1, x] && v == m[y + 1, x + 1]) score += 3;
                }

            // 规则 3：11 格窗口里出现 10111010000 或 00001011101（形似定位图形）
            for (int y = 0; y < size; y++)
                for (int x = 0; x <= size - 11; x++)
                {
                    if (FinderLikeRow(m, y, x)) score += 40;
                    if (FinderLikeCol(m, x, y)) score += 40;
                }

            // 规则 4：深色比例偏离 50%
            int dark = 0;
            for (int y = 0; y < size; y++)
                for (int x = 0; x < size; x++) if (m[y, x]) dark++;
            int total = size * size;
            int percent = dark * 100 / total;
            int dev = Math.Abs(percent - 50) / 5;
            score += dev * 10;

            return score;
        }

        private static readonly int[] PatternA = { 1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0 };
        private static readonly int[] PatternB = { 0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1 };

        private static bool FinderLikeRow(bool[,] m, int y, int x)
        {
            bool a = true, b = true;
            for (int i = 0; i < 11 && (a || b); i++)
            {
                var v = m[y, x + i] ? 1 : 0;
                if (v != PatternA[i]) a = false;
                if (v != PatternB[i]) b = false;
            }
            return a || b;
        }

        private static bool FinderLikeCol(bool[,] m, int y, int x)
        {
            bool a = true, b = true;
            for (int i = 0; i < 11 && (a || b); i++)
            {
                var v = m[y + i, x] ? 1 : 0;
                if (v != PatternA[i]) a = false;
                if (v != PatternB[i]) b = false;
            }
            return a || b;
        }
    }
}

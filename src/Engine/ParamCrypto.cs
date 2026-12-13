using System;
using System.Linq;
using System.Numerics;
using System.Security.Cryptography;
using System.Text;

namespace OrangeJuiceMusic.Engine
{
    /// <summary>
    /// 云端音源接口的 weapi 参数加密（AES-128-CBC 双层 + RSA 无填充模幂）。
    /// 必须与过渡期 js 引擎的实现逐字节一致，
    /// 否则接口会静默返回空结果（不报错，只是搜不出东西）。
    /// </summary>
    internal static class ParamCrypto
    {
        private const string PubKey = "010001";
        private const string Modulus =
            "00e0b509f6259df8642dbc35662901477df22677ec152b5ff68ace615bb7b725152b3ab17a876aea8a5aa76d2e417629ec4ee341f56135fccf695280104e0312ecbda92557c93870114af6c9d05c4f7f0c3685b7a46bee255932575cce10b424d813cfe4875d3e82047b97ddef52741d546b8e289dc6935b3ece0462db0a22b8e7";

        private const string NonceKey = "0CoJUm6Qyw8W8jud";
        private const string Iv = "0102030405060708";

        /// <summary>AES-128-CBC 加密后返回 Base64（对应 JS 的 aes()）</summary>
        public static string Aes(string text, string key, string iv)
        {
            using var aes = System.Security.Cryptography.Aes.Create();
            aes.Key = Encoding.UTF8.GetBytes(key);
            aes.IV = Encoding.UTF8.GetBytes(iv);
            aes.Mode = CipherMode.CBC;
            aes.Padding = PaddingMode.PKCS7;
            using var enc = aes.CreateEncryptor();
            var plain = Encoding.UTF8.GetBytes(text);
            var cipher = enc.TransformFinalBlock(plain, 0, plain.Length);
            return Convert.ToBase64String(cipher);
        }

        /// <summary>RSA 无填充模幂（对应 JS 的 rsa()）：文本反转取字节 → 十六进制 → 模幂 → 256 位十六进制</summary>
        public static string Rsa(string text)
        {
            var reversed = new string(text.Reverse().ToArray());
            var bytes = Encoding.UTF8.GetBytes(reversed);
            var hex = Convert.ToHexString(bytes).ToLowerInvariant();

            // 前缀 0 保证按正整数解析（BigInteger 的 HexNumber 会按补码处理最高位）
            var m = BigInteger.Parse("0" + hex, System.Globalization.NumberStyles.HexNumber);
            var e = BigInteger.Parse("0" + PubKey, System.Globalization.NumberStyles.HexNumber);
            var n = BigInteger.Parse("0" + Modulus, System.Globalization.NumberStyles.HexNumber);

            var r = BigInteger.ModPow(m, e, n);
            return r.ToString("x").PadLeft(256, '0');
        }

        /// <summary>生成 weapi 请求体（对应 JS 的 weapi()）</summary>
        public static string Build(string jsonData, string secretHex = null)
        {
            var secret = secretHex ?? Convert.ToHexString(RandomNumberGenerator.GetBytes(8)).ToLowerInvariant();
            var p1 = Aes(jsonData, NonceKey, Iv);
            var p2 = Aes(p1, secret, Iv);
            return "params=" + Uri.EscapeDataString(p2) + "&encSecKey=" + Rsa(secret);
        }
    }
}

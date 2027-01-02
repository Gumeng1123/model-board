package com.modelboard.board.app;

import org.json.JSONObject;

import java.nio.charset.StandardCharsets;

import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;

/**
 * 离线凭证包导入（不依赖电脑在线，也不需要与电脑同一网络）：
 * 文本格式：MODELBOARD-OFFLINE|1|<tokenB64url>|<envelopeB64>
 * envelope = salt[16] | iv[12] | tag[16] | ct，密钥 = PBKDF2-SHA256(token, salt, 150k, 32B)。
 * 与 PC 端 src/cred-export.mjs createOfflineBlob() 严格对齐；解密全部在本机完成，不发起任何网络请求。
 */
public final class OfflineCredImporter {

    /** 离线密文有效期（与 PC 侧提示一致：7 天）；payload.at 为生成时间。 */
    private static final long MAX_AGE_MS = 7L * 24 * 3600 * 1000;

    private static final int PBKDF2_ITERS = 150_000;

    public static final class Parsed {
        public boolean ok;
        public String error = "";
        public String token = "";
        public String envelopeB64 = "";
        public String prefix = "";
    }

    /** 解析文本（前缀大小写不敏感，容忍首尾空白/换行/引号）。 */
    public static Parsed parse(String text) {
        Parsed p = new Parsed();
        if (text == null) {
            p.error = "密文内容为空";
            return p;
        }
        String t = text.trim();
        // 去掉可能的包裹引号与换行（微信/QQ 复制常带换行）
        if (t.length() >= 2 && ((t.startsWith("\"") && t.endsWith("\"")) || (t.startsWith("'") && t.endsWith("'")))) {
            t = t.substring(1, t.length() - 1).trim();
        }
        t = t.replaceAll("\\s+", "");
        int bar = t.indexOf('|');
        if (bar <= 0) {
            p.error = "密文格式不正确：缺少分隔符";
            return p;
        }
        String head = t.substring(0, bar);
        if (!"MODELBOARD-OFFLINE".equalsIgnoreCase(head)) {
            p.error = "不是离线同步密文（应以 MODELBOARD-OFFLINE| 开头）";
            return p;
        }
        String[] parts = t.split("\\|");
        if (parts.length < 4) {
            p.error = "密文不完整：应包含令牌与密文包";
            return p;
        }
        if (!"1".equals(parts[1].trim()) && !"2".equals(parts[1].trim())) {
            p.error = "密文版本不受支持（当前仅支持 v1/v2）";
            return p;
        }
        p.prefix = parts[1].trim();
        p.token = parts[2].trim();
        p.envelopeB64 = parts[3].trim();
        if (p.token.isEmpty() || p.envelopeB64.isEmpty()) {
            p.error = "密文内容不完整";
            return p;
        }
        p.ok = true;
        return p;
    }

    /** 解密并导入（纯本机操作，无网络）。 */
    public static CredImporter.Result importBlob(String text, AccountStore store, Engine engine) {
        CredImporter.Result out = new CredImporter.Result();
        Parsed p = parse(text);
        if (!p.ok) {
            out.error = p.error;
            return out;
        }
        try {
            byte[] env = android.util.Base64.decode(p.envelopeB64, android.util.Base64.NO_WRAP);
            if (env.length < 16 + 12 + 16) {
                out.error = "密文包长度不正确";
                return out;
            }
            byte[] salt = new byte[16];
            System.arraycopy(env, 0, salt, 0, 16);
            byte[] iv = new byte[12];
            System.arraycopy(env, 16, iv, 0, 12);
            byte[] tag = new byte[16];
            System.arraycopy(env, 28, tag, 0, 16);
            byte[] ct = new byte[env.length - 44];
            System.arraycopy(env, 44, ct, 0, ct.length);

            byte[] tokenBytes = p.token.getBytes(StandardCharsets.UTF_8);
            javax.crypto.spec.SecretKeySpec key = CredImporter.deriveKey(tokenBytes, salt, PBKDF2_ITERS);

            byte[] plain;
            try {
                Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
                cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, iv));
                plain = cipher.doFinal(concat(ct, tag));
            } catch (Exception e) {
                out.error = "密文解密失败：内容被修改、格式不完整或并非同一份密文";
                return out;
            }
            // v2：明文为 deflateRaw 压缩的 JSON，解密后再解压
            if ("2".equals(p.prefix)) {
                plain = inflateRaw(plain);
            }
            JSONObject payload = new JSONObject(new String(plain, StandardCharsets.UTF_8));

            // 过期校验（payload.at 为生成时间）
            long at = payload.optLong("at", 0L);
            if (at > 0 && System.currentTimeMillis() - at > MAX_AGE_MS) {
                out.error = "离线密文已超过有效期（7 天），请在电脑端重新生成";
                return out;
            }

            CredImporter.Result r = CredImporter.applyPayload(payload, store, engine);
            return r;
        } catch (Exception e) {
            out.error = "离线密文导入失败：" + e.getMessage();
            return out;
        }
    }

    private static byte[] concat(byte[] a, byte[] b) {
        byte[] o = new byte[a.length + b.length];
        System.arraycopy(a, 0, o, 0, a.length);
        System.arraycopy(b, 0, o, a.length, b.length);
        return o;
    }

    /** zlib raw inflate（对应 Node 的 zlib.deflateRawSync / level 9）。 */
    private static byte[] inflateRaw(byte[] src) throws Exception {
        java.util.zip.Inflater inf = new java.util.zip.Inflater(true);
        try {
            inf.setInput(src);
            java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream(src.length * 2);
            byte[] buf = new byte[8192];
            while (!inf.finished()) {
                int n = inf.inflate(buf);
                if (n > 0) {
                    bos.write(buf, 0, n);
                } else if (inf.needsInput() || inf.needsDictionary()) {
                    break;
                }
            }
            return bos.toByteArray();
        } finally {
            inf.end();
        }
    }
}

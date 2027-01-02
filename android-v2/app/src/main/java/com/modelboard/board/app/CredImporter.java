package com.modelboard.board.app;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;

import javax.crypto.Cipher;
import javax.crypto.SecretKeyFactory;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.PBEKeySpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * 凭证扫码导入：解析 MODELBOARD-EXPORT 二维码 → challenge 拿 salt →
 * PBKDF2-SHA256(token, salt, 150k, 32B) 派生密钥 → AES-256-GCM 解密凭证包 → 落盘 AccountStore。
 * 与 PC 端 src/cred-export.mjs 严格对齐（envelope = salt[16] | iv[12] | tag[16] | ct，base64）。
 * 明文凭证仅在解密后瞬间存在于内存，落盘前立即经 SecureStore 加密。
 */
public final class CredImporter {

    public static final class Result {
        public boolean ok;
        public String error = "";
        public int importedAccounts;
        public int importedScnet;
        public int importedMass;
        public int failedAccounts;
        public String failedReason = "";
        public String summary = "";
    }

    private static final int PBKDF2_ITERS = 150_000;

    /** 二维码内容结构。 */
    public static final class Qr {
        public String host = "";       // "192.168.1.5:3458" 或多 IP 逗号分隔
        public int port;
        public String token = "";
        public String serverName = "";
    }

    public static Qr parseQr(String text) {
        Qr q = new Qr();
        if (text == null) return q;
        String t = text.trim();
        // 前缀大小写不敏感：部分输入法/复制链路会把 MODELBOARD-EXPORT 改成 MODELBOARD-export
        if (t.length() < 18 || !t.substring(0, 18).equalsIgnoreCase("MODELBOARD-EXPORT|")) return q;
        t = "MODELBOARD-EXPORT|" + t.substring(18);
        String[] parts = t.split("\\|");
        // MODELBOARD-EXPORT | 1 | ips | port | token | serverName
        if (parts.length < 5 || !"1".equals(parts[1])) return q;
        q.host = parts[2] == null ? "" : parts[2].trim();
        try { q.port = Integer.parseInt(parts[3].trim()); } catch (Exception ignored) {}
        q.token = parts[4] == null ? "" : parts[4].trim();
        q.serverName = parts.length > 5 && parts[5] != null ? parts[5].trim() : "";
        if (q.host.isEmpty() || q.port <= 0 || q.token.isEmpty()) {
            q.port = 0; // 标记无效
        }
        return q;
    }

    private static String httpPostJson(String url, String body, String bearer, int timeoutMs) throws Exception {
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("Content-Type", "application/json");
        if (bearer != null && !bearer.isEmpty()) headers.put("Authorization", "Bearer " + bearer);
        Http.Resp r = Http.post(url, headers, body, timeoutMs);
        if (r.body == null || r.body.isEmpty()) throw new Exception("服务器无响应（HTTP " + r.status + "）");
        return r.body;
    }

    /** 完整导入流程。engine 仅用于 clearCache。 */
    public static Result importFromQr(String qrText, AccountStore store, Engine engine) {
        Result out = new Result();
        Qr q = parseQr(qrText);
        if (q.port <= 0) {
            out.error = "不是有效的 ModelBoard 凭证同步二维码";
            return out;
        }
        // 多 IP 逐个尝试（电脑可能有多个网卡）
        Exception lastErr = null;
        for (String ip : q.host.split(",")) {
            String host = ip.trim();
            if (host.isEmpty()) continue;
            try {
                Result r = importFromHost(host, q.port, q.token, store, engine);
                if (r.ok) return r;
                lastErr = new Exception(r.error);
                // 令牌无效/会话过期对所有 IP 结果一致，直接返回
                if (r.error.contains("令牌") || r.error.contains("过期") || r.error.contains("不存在")) return r;
            } catch (Exception e) {
                lastErr = e;
            }
        }
        out.error = lastErr == null ? "连接电脑失败" : ("同步失败：" + lastErr.getMessage());
        return out;
    }

    private static Result importFromHost(String host, int port, String token, AccountStore store, Engine engine) throws Exception {
        Result out = new Result();
        String base = "http://" + host + ":" + port;

        // 1) challenge：验证令牌并取 salt
        JSONObject chReq = new JSONObject();
        chReq.put("token", token);
        String chRaw = httpPostJson(base + "/cred-challenge", chReq.toString(), null, 8000);
        JSONObject ch = new JSONObject(chRaw);
        if (!ch.optBoolean("ok")) throw new Exception(ch.has("error") && !Json.optStr(ch, "error").isEmpty() ? Json.optStr(ch, "error") : "电脑端拒绝了本次同步");
        String saltB64 = Json.optStr(ch, "salt");
        if (saltB64.isEmpty()) throw new Exception("电脑端返回的派生参数无效");

        // 2) 派生密钥：PBKDF2-SHA256(token, salt, 150k, 32B)
        byte[] salt = android.util.Base64.decode(saltB64, android.util.Base64.NO_WRAP);
        byte[] tokenBytes = token.getBytes(StandardCharsets.UTF_8);
        SecretKeySpec key = deriveKey(tokenBytes, salt, PBKDF2_ITERS);

        // 3) payload：Bearer 令牌换密文包
        JSONObject plReq = new JSONObject();
        plReq.put("token", token);
        String plRaw = httpPostJson(base + "/cred-payload", plReq.toString(), token, 15000);
        JSONObject pl = new JSONObject(plRaw);
        if (!pl.optBoolean("ok")) throw new Exception(pl.has("error") && !Json.optStr(pl, "error").isEmpty() ? Json.optStr(pl, "error") : "获取凭证包失败");
        String envelopeB64 = Json.optStr(pl, "envelope");
        if (envelopeB64.isEmpty()) throw new Exception("凭证包为空");

        // 4) 解密：envelope = salt[16] | iv[12] | tag[16] | ct
        byte[] env = android.util.Base64.decode(envelopeB64, android.util.Base64.NO_WRAP);
        if (env.length < 16 + 12 + 16) throw new Exception("凭证包格式不正确");
        byte[] iv = new byte[12];
        System.arraycopy(env, 16, iv, 0, 12);
        byte[] tag = new byte[16];
        System.arraycopy(env, 16 + 12, tag, 0, 16);
        byte[] ct = new byte[env.length - 16 - 12 - 16];
        System.arraycopy(env, 16 + 12 + 16, ct, 0, ct.length);

        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, iv));
        cipher.updateAAD(new byte[0]); // 无 AAD，与 PC 端一致
        byte[] plain;
        try {
            plain = cipher.doFinal(concat(ct, tag)); // Java GCM 期望密文尾接 tag
        } catch (Exception e) {
            // 兼容部分实现：tag 已单独校验时
            cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, iv));
            plain = cipher.doFinal(ct);
        }
        String json = new String(plain, StandardCharsets.UTF_8);
        JSONObject payload = new JSONObject(json);

        // 5) 落盘
        out = applyPayload(payload, store, engine);
        return out;
    }

    private static byte[] concat(byte[] a, byte[] b) {
        byte[] out = new byte[a.length + b.length];
        System.arraycopy(a, 0, out, 0, a.length);
        System.arraycopy(b, 0, out, a.length, b.length);
        return out;
    }

    static SecretKeySpec deriveKey(byte[] token, byte[] salt, int iters) throws Exception {
        PBEKeySpec spec = new PBEKeySpec(toChars(token), salt, iters, 256);
        SecretKeyFactory f = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256");
        byte[] key = f.generateSecret(spec).getEncoded();
        spec.clearPassword();
        return new SecretKeySpec(key, "AES");
    }

    /** PBKDF2 输入为原始字节（token 是 ASCII base64url，直接按 char 转换无损）。 */
    private static char[] toChars(byte[] b) {
        char[] c = new char[b.length];
        for (int i = 0; i < b.length; i++) c[i] = (char) (b[i] & 0xFF);
        return c;
    }

    /** 单条账号落盘：失败只记账不中断（其余账号仍可导入），并保留失败原因。 */
    private static boolean saveAccount(AccountStore store, String platform, AccountStore.Entry e, Result out) {
        try {
            store.upsert(platform, e, "key");
            return true;
        } catch (Exception ex) {
            out.failedAccounts++;
            if (out.failedReason.isEmpty()) out.failedReason = ex.getMessage() == null ? String.valueOf(ex) : ex.getMessage();
            return false;
        }
    }

    /** 将解密后的 payload 写入 AccountStore。逐平台调用既有验证语义（同手动登录）。 */
    static Result applyPayload(JSONObject payload, AccountStore store, Engine engine) {
        Result out = new Result();
        try {
            JSONObject accounts = Json.obj(payload.opt("accounts"));
            if (accounts != null) {
                // WorkBuddy 国内 / 国际
                for (String plat : new String[]{"workbuddy", "workbuddy-ai"}) {
                    org.json.JSONArray arr = accounts.optJSONArray(plat);
                    if (arr == null) continue;
                    for (int i = 0; i < arr.length(); i++) {
                        JSONObject a = Json.obj(arr.opt(i));
                        if (a == null) continue;
                        JSONObject auth = Json.obj(a.opt("auth"));
                        if (auth == null || Json.optStr(auth, "access").isEmpty()) continue;
                        String uid = Json.optStr(a, "uid");
                        if (uid.isEmpty()) continue;
                        AccountStore.Entry e = new AccountStore.Entry();
                        e.key = Json.optStr(a, "key");
                        if (e.key.isEmpty()) e.key = plat + ":" + uid;
                        e.uid = uid;
                        e.label = Json.optStr(a, "label");
                        e.auth = auth;
                        if (saveAccount(store, plat, e, out)) out.importedAccounts++;
                    }
                }
                // QwenWork
                org.json.JSONArray qw = accounts.optJSONArray("qwenwork");
                if (qw != null) {
                    for (int i = 0; i < qw.length(); i++) {
                        JSONObject a = Json.obj(qw.opt(i));
                        if (a == null) continue;
                        JSONObject auth = Json.obj(a.opt("auth"));
                        String token = auth == null ? "" : Json.optStr(auth, "deviceToken", "access");
                        if (token.isEmpty()) continue;
                        String uid = Json.optStr(a, "uid");
                        AccountStore.Entry e = new AccountStore.Entry();
                        e.key = Json.optStr(a, "key");
                        if (e.key.isEmpty()) e.key = uid.isEmpty() ? "qwen:imp:" + i : "qwen:uid:" + uid;
                        e.uid = uid;
                        e.label = Json.optStr(a, "label");
                        e.plan = Json.optStr(a, "plan");
                        e.auth = auth;
                        if (saveAccount(store, "qwenwork", e, out)) out.importedAccounts++;
                    }
                }
                // 豆包
                org.json.JSONArray db = accounts.optJSONArray("doubao-work");
                if (db != null) {
                    for (int i = 0; i < db.length(); i++) {
                        JSONObject a = Json.obj(db.opt(i));
                        if (a == null) continue;
                        JSONObject auth = Json.obj(a.opt("auth"));
                        if (auth == null || Json.optStr(auth, "cookieHeader").isEmpty()) continue;
                        AccountStore.Entry e = new AccountStore.Entry();
                        e.key = Json.optStr(a, "key");
                        if (e.key.isEmpty()) e.key = "doubao:imp:" + i;
                        e.uid = Json.optStr(a, "uid");
                        e.label = Json.optStr(a, "label");
                        if (e.label.isEmpty()) e.label = "豆包工作账号";
                        e.auth = auth;
                        if (saveAccount(store, "doubao-work", e, out)) out.importedAccounts++;
                    }
                }
            }
            // SCNet 单会话
            JSONObject sc = Json.obj(payload.opt("scnet"));
            if (sc != null && !Json.optStr(sc, "token").isEmpty()) {
                ScnetProvider.Session s = new ScnetProvider.Session();
                s.token = Json.optStr(sc, "token");
                s.jsessionid = Json.optStr(sc, "jsessionid");
                s.userName = Json.optStr(sc, "userName");
                s.mobile = Json.optStr(sc, "mobile");
                store.saveScnet(s);
                out.importedScnet = 1;
            }
            // Mass 单会话
            JSONObject ms = Json.obj(payload.opt("mass"));
            if (ms != null && !Json.optStr(ms, "cookie").isEmpty()) {
                MassProvider.Session s = new MassProvider.Session();
                s.cookie = Json.optStr(ms, "cookie");
                s.tenantId = Json.optStr(ms, "tenantId");
                s.loginName = Json.optStr(ms, "loginName");
                store.saveMass(s);
                out.importedMass = 1;
            }
            engine.clearCache();
            out.ok = out.importedAccounts + out.importedScnet + out.importedMass > 0;
            if (out.ok) {
                StringBuilder sb = new StringBuilder();
                sb.append("账号 ").append(out.importedAccounts);
                if (out.importedScnet > 0) sb.append(" · SCNet");
                if (out.importedMass > 0) sb.append(" · 蚂蚁 Mass");
                if (out.failedAccounts > 0) {
                    sb.append("（").append(out.failedAccounts).append(" 个保存失败：")
                            .append(out.failedReason).append("）");
                }
                out.summary = sb.toString();
            } else {
                out.error = "凭证包内没有可导入的账号";
                if (out.failedAccounts > 0) out.error = "账号保存失败：" + out.failedReason;
            }
        } catch (Exception e) {
            out.ok = false;
            out.error = "导入失败：" + e.getMessage();
        }
        return out;
    }
}

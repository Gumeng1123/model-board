package com.modelboard.board.app;

import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TimeZone;
import java.util.UUID;

/**
 * QwenWork（千问办公）官方钱包批次接口。契约对应 PC 端 src/qwenwork.mjs。
 */
public final class QwenWorkProvider {
    public static final String BASE = "https://gateway.qwenwork.cn";
    public static final String DEVICE_AUTH_URL =
            BASE + "/device/selectAccounts?challenge=%s&challenge_method=S256&nonce=%s&machine_id=%s"
                    + "&client_id=e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb&redirect_uri=qwenwork-cn://";
    public static final String DEVICE_POLL_URL =
            BASE + "/api/v1/deviceToken/poll?nonce=%s&verifier=%s&challenge_method=S256";

    public static final class Lot {
        public String label = "";
        public double remain;
        public Long expireMs; // null=无到期
        public String unit = "credits";
    }

    public static final class Res {
        public boolean ok;
        public boolean authInvalid; // 401/403
        public String error = "";
        public List<Lot> lots = new ArrayList<>();
        public String userName = "";
        public String userId = "";
        public String plan = "";
        public String contextError = "";
    }

    public static final class Auth {
        public String deviceToken = "";
        public String access = "";
        public String refresh = "";
    }

    /** PC 端 parseTime：数字秒/毫秒，字符串无时区补 +08:00；失败返回 0。 */
    static long parseTime(Object v) {
        if (v instanceof Number) {
            double n = ((Number) v).doubleValue();
            if (!Double.isFinite(n)) return 0;
            return n < 1e12 ? (long) (n * 1000) : (long) n;
        }
        String s = String.valueOf(v == null ? "" : v).trim();
        if (s.isEmpty()) return 0;
        boolean hasTz = s.endsWith("Z") || s.matches(".*[+-]\\d{2}:?\\d{2}$");
        try {
            String norm = hasTz ? s : s.replace(' ', 'T') + "+08:00";
            if (norm.matches("\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?([+-]\\d{2}:\\d{2}|Z)")) {
                SimpleDateFormat fmt = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.US);
                String tail = norm.substring(norm.length() - 6);
                if (tail.matches("[+-]\\d{2}:\\d{2}")) fmt.setTimeZone(TimeZone.getTimeZone("GMT" + tail));
                else fmt.setTimeZone(TimeZone.getTimeZone("UTC"));
                Date d = fmt.parse(norm.substring(0, 19));
                return d == null ? 0 : d.getTime();
            }
            return java.time.Instant.parse(norm.replace("+00:00", "Z")).toEpochMilli();
        } catch (Exception e) {
            return 0;
        }
    }

    private static Map<String, String> headers(String token) {
        Map<String, String> h = new HashMap<>();
        h.put("Authorization", "Bearer " + token);
        h.put("Accept", "application/json");
        h.put("Content-Type", "application/json");
        h.put("User-Agent", "QwenWork/1.1.59");
        h.put("X-Client-Type", "6");
        return h;
    }

    static JSONObject unwrap(JSONObject v) {
        if (v == null) return null;
        JSONObject d = Json.obj(v.opt("data"));
        return (d != null) ? d : v;
    }

    /** 解析钱包批次（对应 parseQwenWorkWallets）；data 缺列表抛异常语义改为返回 null。 */
    static List<Lot> parseWallets(JSONObject walletsPayload, JSONObject ctxPayload, long now, boolean ctxAvailable) {
        JSONObject d = unwrap(walletsPayload);
        if (d == null) return null;
        JSONObject aw = Json.obj(d.opt("active_wallets"));
        if (aw == null) {
            JSONObject aw2 = Json.obj(d.opt("activeWallets"));
            aw = aw2;
        }
        org.json.JSONArray list = aw == null ? null : aw.optJSONArray("wallets");
        if (list == null) return null;
        long refreshMs = 0;
        if (ctxAvailable && ctxPayload != null) {
            JSONObject ctx = unwrap(ctxPayload);
            if (ctx != null) {
                JSONObject plan = Json.obj(ctx.opt("plan"));
                if (plan != null) {
                    String ref = Json.optStr(plan, "next_refresh_date", "next_due_date");
                    if (!ref.isEmpty()) refreshMs = parseTime(ref);
                }
            }
        }
        List<Lot> out = new ArrayList<>();
        for (int i = 0; i < list.length(); i++) {
            JSONObject w = Json.obj(list.opt(i));
            if (w == null) continue;
            Double balance = Json.num(w.opt("balance"));
            if (balance == null || balance <= 0) continue;
            long expireMs = parseTime(w.opt("valid_to") != null ? w.opt("valid_to") : w.opt("validTo"));
            if (expireMs > 0 && expireMs <= now) continue;
            Lot lot = new Lot();
            if (ctxAvailable) {
                boolean monthly = refreshMs > 0 && expireMs > 0 && Math.abs(expireMs - refreshMs) < 120_000;
                lot.label = monthly ? "月度套餐额度" : "任务/活动赠送积分";
            } else {
                lot.label = "积分批次";
            }
            lot.remain = Json.round2(balance);
            lot.expireMs = expireMs > 0 ? expireMs : null;
            out.add(lot);
        }
        return out;
    }

    /** 钱包+账户上下文查询（对应 fetchQwenWorkLots）。 */
    public static Res fetchLots(Auth auth) {
        Res out = new Res();
        String token = auth.deviceToken == null || auth.deviceToken.isEmpty() ? auth.access : auth.deviceToken;
        if (token == null || token.isEmpty()) {
            out.error = "缺少 QwenWork 登录凭证";
            return out;
        }
        Map<String, String> h = headers(token);
        Http.Resp ctxResp = Http.get(BASE + "/api/v1/adapter/user/account-context?include=user,plan,quota", h, 15000);
        Http.Resp walletResp = Http.get(BASE + "/api/v1/adapter/user/wallets", h, 15000);
        if (walletResp.status == 401 || walletResp.status == 403) {
            out.authInvalid = true;
            out.error = "QwenWork 凭证已失效（HTTP " + walletResp.status + "）";
            return out;
        }
        JSONObject walletJson = walletResp.json();
        boolean walletOk = walletResp.ok && walletJson != null;
        if (walletJson != null && walletJson.has("code")) {
            Object code = walletJson.opt("code");
            String cs = String.valueOf(code);
            if (!"ok".equals(cs) && !"0".equals(cs)) walletOk = false;
        }
        if (!walletOk) {
            out.error = "QwenWork 钱包查询失败（HTTP " + walletResp.status + "）";
            return out;
        }
        JSONObject ctxJson = ctxResp.ok ? ctxResp.json() : null;
        boolean ctxOk = ctxResp.ok && ctxJson != null;
        if (ctxJson != null && ctxJson.has("code")) {
            Object code = ctxJson.opt("code");
            String cs = String.valueOf(code);
            if (!"ok".equals(cs) && !"0".equals(cs)) ctxOk = false;
        }
        List<Lot> lots = parseWallets(walletJson, ctxOk ? ctxJson : null, System.currentTimeMillis(), ctxOk);
        if (lots == null) {
            out.error = "QwenWork 钱包接口缺少 active_wallets.wallets 列表";
            return out;
        }
        out.ok = true;
        out.lots = lots;
        if (ctxOk) {
            JSONObject ctx = unwrap(ctxJson);
            if (ctx != null) {
                JSONObject u = Json.obj(ctx.opt("user"));
                if (u != null) {
                    out.userName = Json.optStr(u, "nickname", "name", "username", "email", "mobile");
                    String uid = Json.optStr(u, "id", "user_id", "userId", "uid", "email", "mobile", "username");
                    out.userId = uid.trim();
                }
                JSONObject plan = Json.obj(ctx.opt("plan"));
                if (plan != null) {
                    out.plan = Json.optStr(plan, "name", "title", "plan_name", "level_name");
                }
            }
        } else {
            out.contextError = "账户套餐信息接口未成功返回，批次类别暂标为积分批次";
        }
        return out;
    }

    /** PC 端 qwHeaders（登录轮询用）。 */
    public static Map<String, String> pollHeaders() {
        Map<String, String> h = new HashMap<>();
        h.put("User-Agent", "qoderwork/1.2.1");
        h.put("Accept", "application/json");
        h.put("X-Request-Id", UUID.randomUUID().toString());
        h.put("X-QwenWork-Version", "1.2.1");
        h.put("X-QwenWork-Release-Version", "1.2.1");
        h.put("X-QwenWork-Platform", "android");
        h.put("X-QwenWork-Arch", "arm64");
        h.put("X-QwenWork-Channel", "stable");
        return h;
    }

    /** 设备码轮询一次：返回 token 或 null（pending）。 */
    public static String pollDeviceToken(String nonce, String verifier) {
        String url = String.format(Locale.US, DEVICE_POLL_URL,
                urlEncodeUtf8(nonce), urlEncodeUtf8(verifier));
        Http.Resp r = Http.get(url, pollHeaders(), 15000);
        if (r.status == 404 || r.status == 204 || !r.ok) return null;
        JSONObject j = r.json();
        if (j == null) return null;
        return Json.optStr(j, "token");
    }

    private static String urlEncodeUtf8(String v) {
        try {
            return java.net.URLEncoder.encode(v, "UTF-8");
        } catch (Exception e) {
            return v;
        }
    }

    /** SHA-256 PKCE challenge（base64url）。 */
    public static String s256Challenge(String verifier) {
        try {
            java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(verifier.getBytes(java.nio.charset.StandardCharsets.US_ASCII));
            return android.util.Base64.encodeToString(digest,
                    android.util.Base64.NO_WRAP | android.util.Base64.NO_PADDING | android.util.Base64.URL_SAFE);
        } catch (Exception e) {
            return "";
        }
    }
}

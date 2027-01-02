package com.modelboard.board.app;

import org.json.JSONObject;

import java.net.URLEncoder;
import java.util.HashMap;
import java.util.Map;

/**
 * WorkBuddy 国内版 / 国际版「手机本机直连官方 OAuth」：
 * 手机自己向官方申请 state 与授权页 → 用系统浏览器完成登录（官方页面，无需电脑）
 * → 手机轮询官方 token 接口换取 access/refresh → 拉取账号资料 → 实测积分接口 → 落盘。
 * 契约对应 PC 端 src/workbuddy-auth.mjs（wbStartAuthState / wbPollAuthToken / wbFetchLoginAccount）。
 * 全程只与官方域名通信，不经过电脑、不需要同一局域网。
 */
public final class WorkBuddyAuth {

    public static final class StateRes {
        public boolean ok;
        public String error = "";
        public String state = "";
        public String authUrl = "";
    }

    public static final class PollRes {
        public boolean ok;
        public boolean pending;
        public String error = "";
        public String access = "";
        public String refresh = "";
        public long expiresAt;
        public String domain = "";
        public String enterpriseId = "";
    }

    private static String endpointOf(String provider) {
        return "workbuddy-ai".equals(provider) ? "https://www.workbuddy.ai" : "https://copilot.tencent.com";
    }

    private static String appOf(String provider) {
        return "workbuddy-ai".equals(provider) ? "5.12.5" : "5.13.2";
    }

    private static String defaultHostOf(String provider) {
        return "workbuddy-ai".equals(provider) ? "www.workbuddy.ai" : "www.workbuddy.cn";
    }

    /** 第 1 步：向官方申请登录 state 与授权 URL。 */
    public static StateRes startState(String provider) {
        StateRes out = new StateRes();
        String ep = endpointOf(provider);
        String app = appOf(provider);
        String platform = "workbuddy-ai".equals(provider) ? "workbuddy-ai" : "workbuddy";
        Map<String, String> h = new HashMap<>();
        h.put("Content-Type", "application/json");
        h.put("Accept", "application/json");
        h.put("X-No-Authorization", "true");
        h.put("X-No-User-Id", "true");
        h.put("X-No-Enterprise-Id", "true");
        h.put("X-No-Department-Info", "true");
        h.put("User-Agent", "WorkBuddy/" + app);
        Http.Resp r = Http.post(ep + "/v2/plugin/auth/state?platform=" + platform, h, "{}", 20000);
        JSONObject env = r.json();
        if (r.status == -1 || env == null) {
            out.error = "无法连接 WorkBuddy 官方登录服务（" + (r.status == -1 ? "网络不可用" : "HTTP " + r.status) + "）";
            return out;
        }
        JSONObject data = Json.obj(env.opt("data"));
        String state = data == null ? "" : Json.optStr(data, "state");
        String authUrl = data == null ? "" : Json.optStr(data, "authUrl");
        if (state.isEmpty() || authUrl.isEmpty()) {
            out.error = "官方未返回登录状态：" + (Json.optStr(env, "msg").isEmpty() ? ("HTTP " + r.status) : Json.optStr(env, "msg"));
            return out;
        }
        // 与 PC 端一致：补 version 与一次性 loginSessionId（32 位十六进制）
        StringBuilder sb = new StringBuilder(authUrl);
        sb.append(authUrl.contains("?") ? '&' : '?');
        sb.append("version=").append(app);
        sb.append("&loginSessionId=").append(hex32());
        out.ok = true;
        out.state = state;
        out.authUrl = sb.toString();
        return out;
    }

    /** 第 2 步：轮询一次 token。pending=true 表示用户还没在浏览器里完成登录。 */
    public static PollRes pollOnce(String provider, String state) {
        PollRes out = new PollRes();
        String ep = endpointOf(provider);
        String app = appOf(provider);
        Map<String, String> h = new HashMap<>();
        h.put("Content-Type", "application/json");
        h.put("Accept", "application/json");
        h.put("User-Agent", "WorkBuddy/" + app);
        Http.Resp r = Http.get(ep + "/v2/plugin/auth/token?state=" + enc(state), h, 15000);
        if (r.status == -1) {
            out.ok = true;
            out.pending = true; // 网络抖动按未完成处理，继续轮询
            return out;
        }
        JSONObject env = r.json();
        int code = env == null ? -1 : env.optInt("code", -1);
        if (code == 11217 || r.status == 408 || r.status == 429) {
            out.ok = true;
            out.pending = true;
            return out;
        }
        JSONObject data = env == null ? null : Json.obj(env.opt("data"));
        String access = data == null ? "" : Json.optStr(data, "accessToken");
        if (code != 0 || !r.ok || access.isEmpty()) {
            out.error = env == null ? ("轮询失败（HTTP " + r.status + "）")
                    : (Json.optStr(env, "msg").isEmpty() ? "轮询失败（code=" + code + "）" : Json.optStr(env, "msg"));
            return out;
        }
        out.ok = true;
        out.pending = false;
        out.access = access;
        out.refresh = Json.optStr(data, "refreshToken");
        Long expiresIn = Json.num(data.opt("expiresIn")) != null ? Long.valueOf((long) Json.numOr(data.opt("expiresIn"), 0)) : null;
        if (expiresIn != null && expiresIn > 0) {
            out.expiresAt = System.currentTimeMillis() + expiresIn * 1000L;
        } else {
            out.expiresAt = System.currentTimeMillis() + 28L * 86400000L;
        }
        String domain = Json.optStr(data, "domain");
        out.domain = domain.isEmpty() ? defaultHostOf(provider) : domain;
        out.enterpriseId = Json.optStr(data, "enterpriseId");
        return out;
    }

    /** 第 3 步：用 access 拉账号资料（uid / 昵称 / 企业 ID）。返回 null 表示本次未取到。 */
    public static JSONObject fetchAccount(String provider, String access, String domain, String state) {
        String host = (domain == null || domain.trim().isEmpty()) ? defaultHostOf(provider) : domain.trim();
        String ep = endpointOf(provider);
        Map<String, String> h = new HashMap<>();
        h.put("Accept", "application/json");
        h.put("Authorization", "Bearer " + access);
        h.put("X-Domain", host);
        h.put("User-Agent", "WorkBuddy/" + appOf(provider));
        String url = ep + "/v2/plugin/login/account" + (state == null || state.isEmpty() ? "" : "?state=" + enc(state));
        Http.Resp r = Http.get(url, h, 12000);
        if (r.status == -1) return null;
        JSONObject env = r.json();
        if (env == null) return null;
        JSONObject data = Json.obj(env.opt("data"));
        return data == null || data.length() == 0 ? null : data;
    }

    /** 从 JWT 里解出昵称（尽力而为，失败返回空串）。 */
    public static String jwtName(String token) {
        try {
            String[] parts = String.valueOf(token).split("\\.");
            if (parts.length < 2) return "";
            byte[] json = android.util.Base64.decode(parts[1], android.util.Base64.URL_SAFE | android.util.Base64.NO_WRAP);
            JSONObject jwt = new JSONObject(new String(json, java.nio.charset.StandardCharsets.UTF_8));
            return Json.optStr(jwt, "name", "preferred_username");
        } catch (Exception e) {
            return "";
        }
    }

    /** 从 JWT 里解出 sub（uid 兜底）。 */
    public static String jwtSub(String token) {
        try {
            String[] parts = String.valueOf(token).split("\\.");
            if (parts.length < 2) return "";
            byte[] json = android.util.Base64.decode(parts[1], android.util.Base64.URL_SAFE | android.util.Base64.NO_WRAP);
            JSONObject jwt = new JSONObject(new String(json, java.nio.charset.StandardCharsets.UTF_8));
            return Json.optStr(jwt, "sub");
        } catch (Exception e) {
            return "";
        }
    }

    private static String enc(String s) {
        try { return URLEncoder.encode(s == null ? "" : s, "UTF-8"); } catch (Exception e) { return s; }
    }

    /** 32 位小写十六进制随机串（对应 PC 端 crypto.randomUUID().replace(/-/g,'')）。 */
    private static String hex32() {
        byte[] b = new byte[16];
        new java.security.SecureRandom().nextBytes(b);
        StringBuilder sb = new StringBuilder(32);
        for (byte x : b) {
            sb.append(Character.forDigit((x >> 4) & 0xF, 16));
            sb.append(Character.forDigit(x & 0xF, 16));
        }
        return sb.toString();
    }
}

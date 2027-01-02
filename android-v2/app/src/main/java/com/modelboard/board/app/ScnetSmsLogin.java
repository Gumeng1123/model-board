package com.modelboard.board.app;

import org.json.JSONObject;

import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * SCNet 网页短信验证码登录（手机本机直连官方，不经过电脑）：
 * 移植自 PC 端 src/scnet.mjs createScnetSmsLogin。
 * 流程：
 *  1) send(phone)：captcha 签名 = md5(phone + t + sn + '20250207')，POST /sso/sendRegisterMessageCode.action
 *  2) submit(code)：POST /sso/auth/login.action（mode=2）→ 跟随官方返回的 data URL 重定向吸收 Token / jsessionid Cookie
 *  3) resolveSession 校验并保存会话
 * 仅与 www.scnet.cn 官方域名通信。
 */
public final class ScnetSmsLogin {

    private static final String SALT = "20250207";
    private static final String ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
    private static final String WEB_UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
    private static final String SERVICE_URL = ScnetProvider.BASE + "/ac/api/auth/loginSsoRedirect.action";
    private static final String LOGIN_URL = ScnetProvider.BASE + "/ui/acm/index.html#/login";

    private final Map<String, String> jar = new LinkedHashMap<>();
    private String pendingPhone = "";

    private static String md5Hex(String s) {
        try {
            MessageDigest md = MessageDigest.getInstance("MD5");
            byte[] d = md.digest(s.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder();
            for (byte b : d) sb.append(String.format("%02x", b & 0xFF));
            return sb.toString();
        } catch (Exception e) {
            return "";
        }
    }

    /** 归一化手机号：去掉空格与横线；11 位纯数字自动补 +86。 */
    public static String normalizePhone(String input) {
        String raw = input == null ? "" : input.replaceAll("[\\s-]", "");
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            if (Character.isDigit(c) || c == '+') sb.append(c);
        }
        String d = sb.toString();
        if (d.startsWith("+")) return d;
        if (d.length() == 11) return "+86" + d;
        return d;
    }

    private String cookieHeader() {
        StringBuilder sb = new StringBuilder();
        for (Map.Entry<String, String> e : jar.entrySet()) {
            if (sb.length() > 0) sb.append("; ");
            sb.append(e.getKey()).append('=').append(e.getValue());
        }
        return sb.toString();
    }

    private void absorb(java.util.List<String> setCookies) {
        if (setCookies == null) return;
        for (String raw : setCookies) {
            if (raw == null) continue;
            String pair = raw.split(";")[0];
            int eq = pair.indexOf('=');
            if (eq <= 0) continue;
            String k = pair.substring(0, eq).trim();
            String v = pair.substring(eq + 1).trim();
            if (v.isEmpty()) jar.remove(k);
            else jar.put(k, v);
        }
    }

    private static String form(Map<String, String> fields) {
        StringBuilder sb = new StringBuilder();
        for (Map.Entry<String, String> e : fields.entrySet()) {
            if (e.getValue() == null) continue;
            if (sb.length() > 0) sb.append('&');
            sb.append(enc(e.getKey())).append('=').append(enc(e.getValue()));
        }
        return sb.toString();
    }

    private static String enc(String s) {
        try { return URLEncoder.encode(s == null ? "" : s, "UTF-8"); } catch (Exception e) { return s; }
    }

    /** 表单 POST（手动跟随重定向语义：不自动重定向，便于逐跳吸收 Cookie）。 */
    private Http.Resp webPost(String path, Map<String, String> fields, int timeoutMs) {
        Map<String, String> h = new HashMap<>();
        h.put("user-agent", WEB_UA);
        h.put("referer", LOGIN_URL);
        h.put("origin", ScnetProvider.BASE);
        h.put("accept", "application/json, text/plain, */*");
        h.put("content-type", "application/x-www-form-urlencoded; charset=UTF-8");
        if (!jar.isEmpty()) h.put("cookie", cookieHeader());
        String body = form(fields);
        return Http.callImpl("POST", ScnetProvider.BASE + path, h, body, timeoutMs, false);
    }

    /** 第 1 步：发送短信验证码。 */
    public JSONObject send(String phoneInput) {
        JSONObject out = new JSONObject();
        try {
            String phone = normalizePhone(phoneInput);
            if (!phone.matches("^\\+?\\d{6,15}$")) {
                out.put("ok", false);
                out.put("error", "手机号格式不正确");
                return out;
            }
            long t = System.currentTimeMillis();
            StringBuilder sn = new StringBuilder();
            java.util.Random rnd = new java.util.Random();
            for (int i = 0; i < 10; i++) sn.append(ALPHABET.charAt(rnd.nextInt(ALPHABET.length())));
            String md5 = md5Hex(phone + t + sn.toString() + SALT);

            Map<String, String> f = new LinkedHashMap<>();
            f.put("mobilephoneNum", phone);
            f.put("captcha", md5);
            f.put("t", String.valueOf(t));
            f.put("sn", sn.toString());
            f.put("createBy", "scnet");
            f.put("siteCode", "sacp");
            f.put("service", SERVICE_URL);
            f.put("originalUrl", LOGIN_URL);
            f.put("sensorsAnonId", "");

            Http.Resp r = webPost("/sso/sendRegisterMessageCode.action", f, 20000);
            absorb(r.setCookies);
            if (r.status == -1) {
                out.put("ok", false);
                out.put("error", "网络连接失败：" + r.body.replaceFirst("^ERR:", ""));
                return out;
            }
            JSONObject j = r.json();
            String code = j == null ? "" : String.valueOf(j.opt("code") == null ? "" : j.opt("code"));
            if (j != null && ("0".equals(code) || "1004".equals(code))) {
                pendingPhone = phone;
                out.put("ok", true);
                out.put("phone", phone);
                return out;
            }
            String msg = j == null ? "" : Json.optStr(j, "msg", "message");
            if (msg.isEmpty()) msg = "HTTP " + r.status;
            if (msg.matches("(?is).*(频繁|often|in 60).*")) msg = "发送太频繁，请稍后再试";
            else if (msg.matches("(?is).*(signature|captcha|验证码).*")) msg = "图形验证码校验未通过，请改用「粘贴 Cookie」方式绑定";
            out.put("ok", false);
            out.put("error", msg);
            return out;
        } catch (Exception e) {
            try { out.put("ok", false); out.put("error", "发送失败：" + e.getMessage()); } catch (Exception ignored) {}
            return out;
        }
    }

    /** 第 2 步：提交短信验证码，吸收会话 Cookie 并校验保存。 */
    public JSONObject submit(String smsCode, AccountStore store, Engine engine) {
        JSONObject out = new JSONObject();
        try {
            String code = smsCode == null ? "" : smsCode.trim();
            if (pendingPhone.isEmpty() || code.isEmpty()) {
                out.put("ok", false);
                out.put("error", "请先获取并填写短信验证码");
                return out;
            }
            Map<String, String> f = new LinkedHashMap<>();
            f.put("service", SERVICE_URL);
            f.put("originalUrl", LOGIN_URL);
            f.put("sensorsAnonId", "");
            f.put("captcha", "");
            f.put("mobilephoneNum", pendingPhone);
            f.put("messageCode", code);
            f.put("mode", "2");

            Http.Resp r = webPost("/sso/auth/login.action", f, 25000);
            absorb(r.setCookies);
            JSONObject j = r.json();
            if (j == null || !"0".equals(String.valueOf(j.opt("code")))) {
                String msg = j == null ? ("HTTP " + r.status) : Json.optStr(j, "msg", "message");
                if (msg.isEmpty()) msg = "HTTP " + r.status;
                if (msg.matches("(?is).*(incorrect|password).*")) msg = "提交被误判为密码登录，请重新发送短信验证码";
                else if (msg.matches("(?is).*(expired|invalid|code).*")) msg = "验证码不正确或已过期";
                out.put("ok", false);
                out.put("error", msg);
                return out;
            }

            // 跟随官方返回的 data URL 做两次重定向，吸收最终 Token / jsessionid
            String target = j.opt("data") instanceof String ? Json.optStr(j, "data") : "";
            if (!target.isEmpty()) {
                try {
                    java.net.URL t1 = new java.net.URL(new java.net.URL(ScnetProvider.BASE), target);
                    if (ScnetProvider.BASE.equals(t1.getProtocol() + "://" + t1.getHost())) {
                        Map<String, String> h1 = new HashMap<>();
                        h1.put("user-agent", WEB_UA);
                        if (!jar.isEmpty()) h1.put("cookie", cookieHeader());
                        Http.Resp r1 = Http.callImpl("GET", t1.toString(), h1, null, 20000, false);
                        absorb(r1.setCookies);
                        String loc = r1.location;
                        if (loc != null && !loc.isEmpty()) {
                            java.net.URL t2 = new java.net.URL(t1, loc);
                            if (ScnetProvider.BASE.equals(t2.getProtocol() + "://" + t2.getHost())) {
                                Map<String, String> h2 = new HashMap<>();
                                h2.put("user-agent", WEB_UA);
                                if (!jar.isEmpty()) h2.put("cookie", cookieHeader());
                                Http.Resp r2 = Http.callImpl("GET", t2.toString(), h2, null, 20000, false);
                                absorb(r2.setCookies);
                            }
                        }
                    }
                } catch (Exception ignored) {}
            }

            String token = jar.get("Token");
            if (token == null || token.isEmpty()) token = jar.get("token");
            String jsid = jar.get("jsessionid");
            if (jsid == null || jsid.isEmpty()) jsid = jar.get("JSESSIONID");
            if (token == null || token.isEmpty()) {
                out.put("ok", false);
                out.put("error", "登录成功但未获取到会话 Token（可能触发平台风控），请改用「粘贴 Cookie」方式绑定");
                return out;
            }
            ScnetProvider.Session s = new ScnetProvider.Session();
            s.token = token;
            s.jsessionid = jsid == null ? "" : jsid;
            ScnetProvider.Res check = ScnetProvider.resolveSession(s);
            if (!check.ok) {
                out.put("ok", false);
                out.put("error", check.error.isEmpty() ? "登录后会话校验未通过，请改用「粘贴 Cookie」方式绑定" : check.error);
                return out;
            }
            s.userName = check.userName;
            s.mobile = check.userMobile;
            store.saveScnet(s);
            engine.clearCache();
            out.put("ok", true);
            out.put("accountLabel", check.userName + (check.userMobile.isEmpty() ? "" : " · " + check.userMobile));
            return out;
        } catch (Exception e) {
            try { out.put("ok", false); out.put("error", "验证码登录失败：" + e.getMessage()); } catch (Exception ignored) {}
            return out;
        }
    }
}

package com.modelboard.board.app;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * 蚂蚁数科 DTMaaS（蚂蚁 Mass）Token Plan 套餐查询。
 * 鉴权：maas.antdigital.com 控制台会话 Cookie（白名单字段）。
 * 契约对应 PC 端 src/mass.mjs。
 */
public final class MassProvider {
    public static final String BASE = "https://maas.antdigital.com";
    public static final String CONSOLE_URL = BASE + "/console/token-plan-agent";
    private static final String UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0";
    private static final String LAST_RESORT_TENANT_ID = "2088722720061502";

    private static final java.util.Set<String> ALLOW = new java.util.HashSet<>(java.util.Arrays.asList(
            "authorization", "auth_jwt", "JSESSIONID", "ALIPAYJSESSIONID", "_CHIPS-ALIPAYJSESSIONID",
            "session.cookieNameId", "_CHIPS-session.cookieNameId", "ctoken", "_CHIPS-ctoken", "rtk", "spanner",
            "apay_id", "apay_aid", "apay_sid", "zone", "LoginForm", "LOCALE", "locale", "isEnableLocale",
            "acw_tc", "acw_sc__v2", "aliyungf_tc", "x5sec", "x5step"));

    public static final class Plan {
        public String id = "";
        public String name = "";
        public String code = "";
        public boolean active;
        public boolean usable;
        public String status = "";
        public double totalAmount;
        public double usedAmount;
        public double remainAmount;
        public double remainPct;
        public String unit = "Credits";
        public String startTime = "";
        public String endTime = "";
        public long expireMs;
        public Long remainingDays;
        public double consumeOrder;
    }

    public static final class Credits {
        public double totalRemaining;
        public double reportedTotalRemaining;
        public double totalCredit;
        public double monthlyConsumed;
        public double totalConsumed;
        public Object nearestExpireDays;
        public String nearestExpirePackageName = "";
        public List<Plan> plans = new ArrayList<>();
    }

    public static final class Res {
        public boolean ok;
        public boolean expired;
        public String error = "";
        public Credits credits;
        public String cookie = "";
        public String tenantId = "";
    }

    public static final class Session {
        public String cookie = "";
        public String tenantId = "";
        public String loginName = "";
    }

    // ---------- Cookie 处理 ----------

    private static Map<String, String> parseCookieMap(String cookieStr) {
        Map<String, String> map = new java.util.LinkedHashMap<>();
        if (cookieStr == null) return map;
        for (String part : cookieStr.split("[;\n]")) {
            String s = part.trim();
            if (s.isEmpty() || !s.contains("=")) continue;
            int idx = s.indexOf('=');
            String k = s.substring(0, idx).trim();
            String v = s.substring(idx + 1).trim();
            if (!k.isEmpty() && ALLOW.contains(k) && !map.containsKey(k)) map.put(k, v);
        }
        return map;
    }

    private static String mapToHeader(Map<String, String> map) {
        StringBuilder sb = new StringBuilder();
        boolean first = true;
        for (Map.Entry<String, String> e : map.entrySet()) {
            if (!first) sb.append("; ");
            first = false;
            sb.append(e.getKey()).append('=').append(e.getValue());
        }
        return sb.toString();
    }

    /** 白名单清洗（对应 normalizeCookieHeader）。 */
    public static String normalizeCookieHeader(String raw) {
        String s = raw == null ? "" : raw.trim();
        s = s.replaceFirst("(?i)^cookie\\s*:\\s*", "");
        if (s.startsWith("{") || s.startsWith("[")) {
            try {
                JSONObject j = new JSONObject(s);
                org.json.JSONArray arr = j.optJSONArray("cookies");
                if (arr == null && j.optJSONArray("$") != null) arr = null;
                if (arr != null) {
                    StringBuilder sb = new StringBuilder();
                    boolean first = true;
                    for (int i = 0; i < arr.length(); i++) {
                        JSONObject c = Json.obj(arr.opt(i));
                        if (c == null) continue;
                        String name = Json.optStr(c, "name");
                        String domain = Json.optStr(c, "domain");
                        if (!ALLOW.contains(name)) continue;
                        if (!domain.isEmpty() && !domain.matches("(.^|\\.)antdigital\\.com$") && domain.contains("alipay")) continue;
                        if (!first) sb.append("; ");
                        first = false;
                        sb.append(name).append('=').append(Json.optStr(c, "value"));
                    }
                    s = sb.toString();
                }
            } catch (Exception ignored) {}
        }
        s = s.replaceAll("(?:\r?\n)+\\s*(?:Cookie:\\s*)?", "; ");
        return mapToHeader(parseCookieMap(s));
    }

    private static String mergeSetCookies(String current, List<String> setCookies) {
        Map<String, String> map = parseCookieMap(current);
        if (setCookies != null) {
            for (String line : setCookies) {
                String firstPair = String.valueOf(line).split(";")[0].trim();
                int eq = firstPair.indexOf('=');
                if (eq <= 0) continue;
                String k = firstPair.substring(0, eq).trim();
                String v = firstPair.substring(eq + 1).trim();
                if (!ALLOW.contains(k)) continue;
                if (!v.isEmpty() && !"deleted".equals(v)) map.put(k, v);
                else map.remove(k);
            }
        }
        return mapToHeader(map);
    }

    // ---------- 接口 ----------

    private static Http.Resp fetchEndpoint(String tenantId, String subPath, String cookie) {
        Map<String, String> h = new HashMap<>();
        h.put("Cookie", cookie);
        h.put("User-Agent", UA);
        h.put("Referer", CONSOLE_URL);
        h.put("Accept", "application/json, text/plain, */*");
        return Http.get(BASE + "/api/v1/tenants/" + urlEncode(tenantId) + "/credit/plan/" + subPath, h, 15000);
    }

    private static String urlEncode(String v) {
        try {
            return java.net.URLEncoder.encode(v, "UTF-8");
        } catch (Exception e) {
            return v;
        }
    }

    /** 解析套餐（对应 parseMassPlanPayload）。 */
    public static Credits parsePlans(JSONObject overviewJson, JSONObject packagesJson, long now) {
        JSONObject od = overviewJson == null ? new JSONObject() : (Json.obj(overviewJson.opt("data")) != null ? Json.obj(overviewJson.opt("data")) : new JSONObject());
        JSONObject pd = packagesJson == null ? new JSONObject() : (Json.obj(packagesJson.opt("data")) != null ? Json.obj(packagesJson.opt("data")) : new JSONObject());
        org.json.JSONArray rawList = pd.optJSONArray("packages");
        if (rawList == null) rawList = od.optJSONArray("activePackages");

        List<Plan> plans = new ArrayList<>();
        if (rawList != null) {
            for (int i = 0; i < rawList.length(); i++) {
                JSONObject it = Json.obj(rawList.opt(i));
                if (it == null) continue;
                Plan p = new Plan();
                double totalAmount = Json.numOr(it.opt("totalCredit"), Json.numOr(it.opt("unitCredit"), 0));
                double remainAmount = Math.max(0, Json.numOr(it.opt("remainingCredit"), 0));
                double usedAmount = Math.max(0, it.has("usedCredit")
                        ? Json.numOr(it.opt("usedCredit"), 0)
                        : Math.max(0, totalAmount - remainAmount));
                long expireMs = DoubaoProvider.dateOnlyExpireMs(Json.optStr(it, "expireTime"));
                String status = Json.optStr(it, "status");
                if (status.isEmpty()) status = "ACTIVE";
                boolean active = status.toUpperCase().equals("ACTIVE");
                Long remainingDays;
                Object ed = it.opt("expireDays");
                if (ed != null && !String.valueOf(ed).trim().isEmpty()) {
                    Double n = Json.num(ed);
                    remainingDays = n != null ? n.longValue() : null;
                } else {
                    remainingDays = expireMs > 0 ? Math.max(0, (long) Math.ceil((expireMs - now) / 86400000.0)) : null;
                }
                boolean usable = active && remainAmount > 0 && !(expireMs > 0 && expireMs <= now);
                p.id = Json.optStr(it, "instanceUniqueId");
                p.name = firstNonEmpty(Json.optStr(it, "packageDisplayName"), Json.optStr(it, "packageName"), "Token Plan 套餐");
                p.code = Json.optStr(it, "packageCode");
                p.active = active;
                p.usable = usable;
                p.status = status;
                p.totalAmount = totalAmount;
                p.usedAmount = Json.round3(usedAmount);
                p.remainAmount = Json.round3(remainAmount);
                p.remainPct = totalAmount > 0 ? Math.min(100, Math.max(0, Math.round(remainAmount / totalAmount * 1000) / 10.0)) : 0;
                p.startTime = Json.optStr(it, "effectiveTime");
                p.endTime = Json.optStr(it, "expireTime");
                p.expireMs = expireMs;
                p.remainingDays = remainingDays;
                p.consumeOrder = Json.numOr(it.opt("consumeOrder"), 0);
                plans.add(p);
            }
        }
        plans.sort((a, b) -> Double.compare(a.consumeOrder == 0 ? 999 : a.consumeOrder, b.consumeOrder == 0 ? 999 : b.consumeOrder));
        Credits out = new Credits();
        double usableTotal = 0;
        for (Plan p : plans) if (p.usable) usableTotal += p.remainAmount;
        out.totalRemaining = Json.round3(usableTotal);
        out.reportedTotalRemaining = od.has("totalRemainingCredit") ? Json.numOr(od.opt("totalRemainingCredit"), out.totalRemaining) : out.totalRemaining;
        if (od.has("totalCredit")) {
            out.totalCredit = Json.numOr(od.opt("totalCredit"), 0);
        } else {
            double s = 0;
            for (Plan p : plans) s += p.totalAmount;
            out.totalCredit = s;
        }
        out.monthlyConsumed = od.has("monthlyConsumedCredit") ? Json.numOr(od.opt("monthlyConsumedCredit"), 0) : 0;
        if (od.has("totalConsumedCredit")) {
            out.totalConsumed = Json.numOr(od.opt("totalConsumedCredit"), 0);
        } else {
            double s = 0;
            for (Plan p : plans) s += p.usedAmount;
            out.totalConsumed = s;
        }
        out.nearestExpireDays = od.opt("nearestExpireDays");
        out.nearestExpirePackageName = Json.optStr(od, "nearestExpirePackageName");
        out.plans = plans;
        return out;
    }

    /** 套餐查询（对应 fetchMassPlans）：overview → packages，吸收 Set-Cookie，401/403/expired 判定。 */
    public static Res fetchPlans(Session session) {
        Res out = new Res();
        String cookie = normalizeCookieHeader(session == null ? "" : session.cookie);
        if (cookie.isEmpty()) {
            out.error = "未配置蚂蚁平台会话 Cookie";
            return out;
        }
        String tenantId = session != null && session.tenantId != null && !session.tenantId.trim().isEmpty()
                ? session.tenantId.trim() : LAST_RESORT_TENANT_ID;
        try {
            Http.Resp ov = fetchEndpoint(tenantId, "overview", cookie);
            if (ov.status == -1) {
                out.error = "查询失败：网络异常";
                return out;
            }
            JSONObject ovJson = ov.json();
            if (ov.status == 401 || ov.status == 403 || (ovJson != null && ovJson.optBoolean("success", true) == false)) {
                String detail = "";
                if (ovJson != null) detail = firstNonEmpty(Json.optStr(ovJson, "errorDetail"), Json.optStr(ovJson, "errorMsg"));
                if (detail.isEmpty()) detail = ov.body == null ? "" : ov.body.substring(0, Math.min(120, ov.body.length()));
                boolean expired = ov.status == 401 || ov.status == 403
                        || detail.matches("(?i).*(verifyUserSession|登录|session).*");
                out.expired = expired;
                out.error = expired ? "蚂蚁平台会话已过期或未登录，请重新扫码绑定"
                        : String.format(java.util.Locale.US, "套餐接口返回异常（HTTP %d）：%s", ov.status, detail);
                return out;
            }
            String finalCookie = ov.setCookies != null && !ov.setCookies.isEmpty() ? mergeSetCookies(cookie, ov.setCookies) : cookie;
            Http.Resp pk = fetchEndpoint(tenantId, "packages", finalCookie);
            if (pk.setCookies != null && !pk.setCookies.isEmpty()) finalCookie = mergeSetCookies(finalCookie, pk.setCookies);
            JSONObject pkJson = pk.json();
            if (pk.status == 401 || pk.status == 403 || (pkJson != null && pkJson.optBoolean("success", true) == false)) {
                out.expired = true;
                out.error = "蚂蚁平台会话已失效，请重新扫码绑定";
                return out;
            }
            if (ovJson == null || pkJson == null || !ovJson.optBoolean("success", false) || !pkJson.optBoolean("success", false) || Json.obj(pkJson.opt("data")) == null) {
                out.error = "蚂蚁套餐接口返回格式异常";
                return out;
            }
            String reportedTenant = "";
            if (Json.obj(ovJson.opt("data")) != null) reportedTenant = Json.optStr(Json.obj(ovJson.opt("data")), "tenantId");
            if (reportedTenant.isEmpty() && Json.obj(pkJson.opt("data")) != null) {
                reportedTenant = Json.optStr(Json.obj(pkJson.opt("data")), "tenantId");
            }
            if (!reportedTenant.isEmpty()) tenantId = reportedTenant;
            Credits credits = parsePlans(ovJson, pkJson, System.currentTimeMillis());
            out.ok = true;
            out.credits = credits;
            out.cookie = normalizeCookieHeader(finalCookie);
            out.tenantId = tenantId;
            return out;
        } catch (Exception e) {
            out.error = "查询失败：" + e.getMessage();
            return out;
        }
    }

    private static String firstNonEmpty(String... vals) {
        for (String v : vals) if (v != null && !v.trim().isEmpty()) return v.trim();
        return "";
    }
}

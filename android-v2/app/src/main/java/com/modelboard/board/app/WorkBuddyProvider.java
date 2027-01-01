package com.modelboard.board.app;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * WorkBuddy 国内版 / 国际版：积分包批次查询（/billing/meter/get-user-resource）
 * 与官方签到协议（/v2/billing/meter/*）。契约对应 PC 端 workbuddy.mjs / workbuddy-auth.mjs。
 */
public final class WorkBuddyProvider {
    public static final class Site {
        public final String origin, host, platform, app, electronName, chrome, electronVersion;
        Site(String origin, String host, String platform, String app, String electronName, String chrome, String electronVersion) {
            this.origin = origin; this.host = host; this.platform = platform;
            this.app = app; this.electronName = electronName; this.chrome = chrome; this.electronVersion = electronVersion;
        }
    }

    public static final Site CN = new Site("https://www.workbuddy.cn", "www.workbuddy.cn", "workbuddy",
            "5.13.2", "WorkBuddy", "138.0.7204.251", "37.10.3");
    public static final Site INTL = new Site("https://www.workbuddy.ai", "www.workbuddy.ai", "workbuddy-ai",
            "5.12.5", "WorkBuddyAI", "138.0.7204.251", "37.10.3");

    public static Site siteOf(String provider) {
        return "workbuddy-ai".equals(provider) ? INTL : CN;
    }

    private static final String[] CN_BASES = {
            "https://www.codebuddy.cn/billing/meter/get-user-resource",
            "https://www.codebuddy.cn/v2/billing/meter/get-user-resource",
            "https://copilot.tencent.com/v2/billing/meter/get-user-resource",
    };
    private static final String[] INTL_BASES = {
            "https://www.workbuddy.ai/billing/meter/get-user-resource",
    };

    private static final long FAR_FUTURE_MS = 730L * 86400000L; // 占位日期过滤

    // ---------- 凭证 ----------
    public static final class Auth {
        public String provider = "workbuddy";
        public String access = "";
        public String refresh = "";
        public long expires;
        public String domain = "";
        public String uid = "";
        public String enterpriseId = "";

        public JSONObject toJson() {
            JSONObject o = new JSONObject();
            try {
                o.put("provider", provider);
                o.put("access", access);
                o.put("refresh", refresh);
                o.put("expires", expires);
                o.put("domain", domain);
                o.put("uid", uid);
                o.put("enterpriseId", enterpriseId);
            } catch (Exception ignored) {}
            return o;
        }

        public static Auth fromJson(JSONObject o) {
            Auth a = new Auth();
            if (o == null) return a;
            a.provider = Json.optStr(o, "provider");
            if (a.provider.isEmpty()) a.provider = "workbuddy";
            a.access = Json.optStr(o, "access");
            a.refresh = Json.optStr(o, "refresh");
            a.expires = o.optLong("expires", 0L);
            a.domain = Json.optStr(o, "domain");
            a.uid = Json.optStr(o, "uid");
            a.enterpriseId = Json.optStr(o, "enterpriseId");
            return a;
        }
    }

    // ---------- 批次模型 ----------
    public static final class Pkg {
        public String name = "";
        public String label = "";
        public double remain;
        public double size;
        public Long expireMs; // null 表示无固定到期
    }

    public static final class MeterRes {
        public boolean ok;
        public boolean authInvalid;   // 401/403：需续期
        public String error = "";
        public List<Pkg> packages = new ArrayList<>();
    }

    // ---------- 工具 ----------

    /** 北京时间 / 秒毫秒时间戳解析（对应 beijingMs）。 */
    public static long beijingMs(Object text) {
        if (text == null) return 0;
        if (text instanceof Number) {
            double v = ((Number) text).doubleValue();
            return (v > 1e9 && v < 1e12) ? (long) (v * 1000) : (long) v;
        }
        String s = String.valueOf(text).trim();
        if (s.isEmpty()) return 0;
        if (s.matches("\\d+(\\.\\d+)?")) {
            double n = Double.parseDouble(s);
            return (n > 1e9 && n < 1e12) ? (long) (n * 1000) : (long) n;
        }
        try {
            String iso = s.replace(' ', 'T');
            boolean hasTz = iso.endsWith("Z") || iso.matches(".*[+-]\\d{2}:?\\d{2}$");
            String norm = hasTz ? iso : iso + "+08:00";
            java.text.SimpleDateFormat fmt;
            if (norm.matches("\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?\\+08:00")) {
                fmt = new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", java.util.Locale.US);
            } else if (norm.matches("\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}(?::\\d{2})?(?:\\.\\d+)?\\+08:00")) {
                fmt = new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm", java.util.Locale.US);
            } else {
                // ISO8601 带时区：交给 DateTimeFormatter
                return java.time.Instant.parse(norm.replace("+00:00", "Z")).toEpochMilli();
            }
            fmt.setTimeZone(java.util.TimeZone.getTimeZone("GMT+08:00"));
            java.util.Date d = fmt.parse(norm);
            return d == null ? 0 : d.getTime();
        } catch (Exception e) {
            return 0;
        }
    }

    private static String domainOf(Auth a) {
        if (a.domain != null && !a.domain.trim().isEmpty()) return a.domain.trim().toLowerCase();
        return siteOf(a.provider).host;
    }

    private static String checkinAgent(Site site) {
        boolean same = site.electronName.toLowerCase().equals(site.platform.toLowerCase());
        String names = same ? site.electronName + "/" + site.app
                : site.electronName + "/" + site.app + " " + site.platform + "/" + site.app;
        return "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
                + names + " Chrome/" + site.chrome + " Electron/" + site.electronVersion + " Safari/537.36";
    }

    /** 积分包查询必需头集合（meter 接口），对应 fetchWorkBuddyPackages。 */
    private static Map<String, String> packagesHeaders(Auth a) {
        Site site = siteOf(a.provider);
        Map<String, String> h = new HashMap<>();
        h.put("Authorization", "Bearer " + a.access);
        h.put("X-User-Id", a.uid == null ? "" : a.uid);
        h.put("Accept", "application/json, text/plain, */*");
        h.put("Origin", site.origin);
        h.put("Referer", site.origin + "/profile/growth-center");
        h.put("X-Domain", domainOf(a));
        h.put("X-Product", "SaaS");
        h.put("X-IDE-Type", "WorkBuddy");
        h.put("X-IDE-Name", "WorkBuddy");
        h.put("X-IDE-Version", "5.9.3");
        h.put("X-Requested-With", "XMLHttpRequest");
        h.put("User-Agent", "WorkBuddy/5.9.3 " + ("workbuddy-ai".equals(a.provider) ? "workbuddy-ai" : "WorkBuddy") + "/5.9.3 CLI/2.165.0");
        if (a.enterpriseId != null && !a.enterpriseId.isEmpty()) {
            h.put("X-Enterprise-Id", a.enterpriseId);
            h.put("X-Tenant-Id", a.enterpriseId);
        } else {
            h.put("X-No-Enterprise-Id", "1");
        }
        return h;
    }

    /** meter 签到调用头集合（对应 wbMeterCall）。 */
    private static Map<String, String> meterHeaders(Auth a) {
        Site site = siteOf(a.provider);
        Map<String, String> h = new HashMap<>();
        h.put("User-Agent", checkinAgent(site));
        h.put("Authorization", "Bearer " + a.access);
        h.put("X-User-Id", a.uid == null ? "" : a.uid);
        h.put("X-Domain", domainOf(a));
        h.put("X-Product", "SaaS");
        h.put("X-IDE-Type", "WorkBuddy");
        if (a.enterpriseId != null && !a.enterpriseId.isEmpty()) {
            h.put("X-Enterprise-Id", a.enterpriseId);
            h.put("X-Tenant-Id", a.enterpriseId);
        }
        return h;
    }

    /** 官方 Accounts 行解析（对应 parseWorkBuddyResources）。 */
    public static List<Pkg> parseResources(JSONObject payload, long now) {
        List<Pkg> out = new ArrayList<>();
        if (payload == null) return out;
        // found = payload?.data?.Response?.Data ?? payload?.data?.Response ?? payload?.data ?? payload
        Object foundObj;
        JSONObject data = Json.obj(payload.opt("data"));
        if (data != null) {
            JSONObject resp = Json.obj(data.opt("Response"));
            if (resp != null && resp.opt("Data") != null) {
                foundObj = resp.opt("Data");
            } else if (resp != null) {
                foundObj = resp;
            } else {
                foundObj = data;
            }
        } else {
            foundObj = payload;
        }
        JSONObject found = Json.obj(foundObj);
        org.json.JSONArray rows = found == null ? null : found.optJSONArray("Accounts");
        if (rows == null) return out;
        for (int i = 0; i < rows.length(); i++) {
            JSONObject a = Json.obj(rows.opt(i));
            if (a == null) continue;
            String unit = Json.optStr(a, "CapacityUnit", "OriginUnit").trim().toLowerCase();
            if (!unit.isEmpty() && !"credit".equals(unit) && !"credits".equals(unit)) continue;
            long end = beijingMs(a.opt("CycleEndTime"));
            if (end > 0 && end <= now) continue;

            Double cycleSize = Json.num(a.opt("CycleCapacitySizePrecise"), a.opt("CycleCapacitySize"));
            Double cycleUsed = Json.num(a.opt("CycleCapacityUsedPrecise"), a.opt("CycleCapacityUsed"));
            Double remain = Json.num(a.opt("CycleCapacityRemainPrecise"), a.opt("CycleCapacityRemain"));
            if (remain == null && cycleSize != null && cycleUsed != null) remain = Math.max(0, cycleSize - cycleUsed);
            if (remain == null) {
                Double grantSize = Json.num(a.opt("CapacitySizePrecise"), a.opt("CapacitySize"));
                Double used = Json.num(a.opt("CapacityUsedPrecise"), a.opt("CapacityUsed"));
                Double capRemain = Json.num(a.opt("CapacityRemainPrecise"), a.opt("CapacityRemain"));
                remain = capRemain != null ? capRemain
                        : (grantSize != null && used != null ? Math.max(0, grantSize - used) : Double.valueOf(0));
            }

            long[] cands = {end, beijingMs(a.opt("DeductionEndTime")), beijingMs(a.opt("ExpiredTime"))};
            Long expire = null;
            for (long t : cands) {
                if (t > 0 && t <= now + FAR_FUTURE_MS) {
                    if (expire == null || t < expire) expire = t;
                }
            }
            Pkg pkg = new Pkg();
            pkg.name = Json.optStr(a, "PackageName", "ProductName");
            if (pkg.name.isEmpty()) pkg.name = "积分包";
            pkg.label = pkg.name.replaceFirst("^Buddy\\s*AI\\s*个人", "").trim();
            if (pkg.label.isEmpty()) pkg.label = pkg.name;
            pkg.remain = Json.round2(remain);
            pkg.size = Json.round2(cycleSize != null ? cycleSize : (Json.num(a.opt("CapacitySizePrecise"), a.opt("CapacitySize")) != null ? Json.numOr(a.opt("CapacitySizePrecise"), Json.numOr(a.opt("CapacitySize"), 0)) : 0));
            pkg.expireMs = expire;
            out.add(pkg);
        }
        return out;
    }

    /** 多 base 轮询积分包查询（对应 fetchWorkBuddyPackages）。 */
    public static MeterRes fetchPackages(Auth a, String realm) {
        MeterRes out = new MeterRes();
        if (a.access == null || a.access.isEmpty()) {
            out.error = "缺少 WorkBuddy 登录凭证";
            return out;
        }
        String[] bases = "intl".equals(realm) ? INTL_BASES : CN_BASES;
        String lastError = "查询失败";
        for (String url : bases) {
            Http.Resp r = Http.post(url, packagesHeaders(a), "{}", 12000);
            if (r.status == 401 || r.status == 403) out.authInvalid = true;
            if (r.status == -1) {
                lastError = r.body.replaceFirst("^ERR:", "连接失败：");
                continue;
            }
            JSONObject j = r.json();
            if (r.ok && j != null && (j.opt("code") == null || j.optInt("code", 0) == 0) && j.opt("data") != null) {
                out.ok = true;
                out.packages = parseResources(j, System.currentTimeMillis());
                return out;
            }
            String msg = j == null ? "" : Json.optStr(j, "msg", "message");
            lastError = ("HTTP " + r.status + " " + msg).trim();
        }
        out.error = lastError;
        return out;
    }

    // ---------- 官方签到协议 ----------

    public static final class CheckinStatus {
        public boolean ok;
        public boolean invalidToken;
        public boolean active = true;
        public boolean todayCheckedIn;
        public double todayCredit;
        public double dailyCredit;
        public String error = "";
    }

    private static Http.Resp meterPost(Auth a, String path, Map<String, String> extra) {
        Map<String, String> h = meterHeaders(a);
        if (extra != null) h.putAll(extra);
        return Http.post(siteOf(a.provider).origin + path, h, "{}", 25000);
    }

    /** 签到状态查询（严格布尔校验，查询失败绝不当作未签到）。 */
    public static CheckinStatus fetchCheckinStatus(Auth a) {
        CheckinStatus st = new CheckinStatus();
        Http.Resp r = meterPost(a, "/v2/billing/meter/checkin-activity-status", null);
        if (r.status == 401 || r.status == 403) {
            st.invalidToken = true;
            st.error = "登录已过期，请重新登录";
            return st;
        }
        if (r.status == -1) {
            st.error = "网络连接失败";
            return st;
        }
        JSONObject body = r.json();
        if (!r.ok || body == null) {
            st.error = body == null ? ("签到状态查询失败（HTTP " + r.status + "）") : Json.optStr(body, "msg");
            if (st.error.isEmpty()) st.error = "签到状态查询失败（HTTP " + r.status + "）";
            return st;
        }
        if (body.has("code") && body.optInt("code", -1) != 0) {
            int code = body.optInt("code", -1);
            if (code == 401 || code == 403 || code == 40101) {
                st.invalidToken = true;
                st.error = "登录已过期，请重新登录";
            } else {
                st.error = Json.optStr(body, "msg");
                if (st.error.isEmpty()) st.error = "签到状态查询失败（code=" + code + "）";
            }
            return st;
        }
        Object dObj = body.has("data") ? body.opt("data") : body;
        JSONObject d = Json.obj(dObj);
        if (d == null) {
            st.error = "签到状态响应缺少 data 对象";
            return st;
        }
        Object rawChecked = d.has("today_checked_in") ? d.opt("today_checked_in") : d.opt("todayCheckedIn");
        // isValidBoolish 严格语义：true / false / 0 / 1，其余一律拒绝
        boolean validBoolish = (rawChecked instanceof Boolean)
                || (rawChecked instanceof Number && (((Number) rawChecked).doubleValue() == 0 || ((Number) rawChecked).doubleValue() == 1));
        if (rawChecked == null || !validBoolish) {
            st.error = "签到状态响应缺少有效的今日签到字段";
            return st;
        }
        st.ok = true;
        Object act = d.opt("active");
        boolean inactive = (act instanceof Boolean && !((Boolean) act))
                || (act instanceof Number && ((Number) act).doubleValue() == 0);
        st.active = !inactive;
        st.todayCheckedIn = Json.truthy(rawChecked);
        st.todayCredit = Json.numOr(d.opt("today_credit"), 0);
        st.dailyCredit = Json.numOr(d.opt("daily_credit"), 0);
        return st;
    }

    // ---------- Token 续期 ----------

    /** 官方 refresh（对应 wbRefreshToken）；失败抛异常。 */
    public static Auth refreshToken(Auth auth) throws Exception {
        if (auth.refresh == null || auth.refresh.isEmpty()) throw new Exception("缺少 refresh token，请重新登录");
        Site site = siteOf(auth.provider);
        Map<String, String> h = new HashMap<>();
        h.put("Authorization", "Bearer " + auth.refresh);
        h.put("User-Agent", "WorkBuddy/" + site.app);
        JSONObject body = new JSONObject();
        body.put("refreshToken", auth.refresh);
        body.put("refresh_token", auth.refresh);
        Http.Resp r = Http.post(site.origin + "/v2/plugin/auth/token/refresh", h, body.toString(), 20000);
        JSONObject env = r.json();
        JSONObject data = env == null ? null : Json.obj(env.opt("data"));
        String access = data == null ? "" : Json.optStr(data, "accessToken");
        if (!r.ok || access.isEmpty()) {
            String msg = env == null ? ("Token 续期失败（HTTP " + r.status + "）") : Json.optStr(env, "msg");
            throw new Exception(msg == null || msg.isEmpty() ? "Token 续期失败（HTTP " + r.status + "）" : msg);
        }
        Auth next = new Auth();
        next.provider = auth.provider;
        next.uid = auth.uid;
        next.domain = auth.domain;
        next.enterpriseId = auth.enterpriseId;
        next.access = access;
        String newRefresh = Json.optStr(data, "refreshToken");
        next.refresh = newRefresh.isEmpty() ? auth.refresh : newRefresh;
        Long expiresIn = Json.num(data.opt("expiresIn")) != null ? (long) Json.numOr(data.opt("expiresIn"), 0) : null;
        Long expiresAt = Json.num(data.opt("expiresAt")) != null ? (long) Json.numOr(data.opt("expiresAt"), 0) : null;
        if (expiresIn != null && expiresIn > 0) {
            next.expires = System.currentTimeMillis() + expiresIn * 1000;
        } else if (expiresAt != null && expiresAt > 0) {
            next.expires = expiresAt < 1e12 ? expiresAt * 1000 : expiresAt;
        } else {
            next.expires = System.currentTimeMillis() + 28L * 86400000L;
        }
        return next;
    }

    // ---------- 签到执行 ----------

    public static final class CheckinResult {
        public boolean ok;
        public boolean authFailed;
        public boolean retryable;
        public String outcome = "";
        public double credit;
        public String message = "";
    }

    /** 官方每日签到（先查状态绝不盲 POST；错误码 1001/1002/1003 语义与 PC 端一致）。 */
    public static CheckinResult runDailyCheckin(Auth a) {
        CheckinResult out = new CheckinResult();
        CheckinStatus st = fetchCheckinStatus(a);
        if (!st.ok) {
            if (st.invalidToken) {
                out.authFailed = true;
                out.outcome = "auth_failed";
                out.message = st.error;
            } else {
                out.outcome = "failed";
                out.retryable = true;
                out.message = st.error.isEmpty() ? "签到状态查询失败，暂不执行签到" : st.error;
            }
            return out;
        }
        if (!st.active) {
            out.outcome = "inactive";
            out.message = "平台当前未开启每日签到活动";
            return out;
        }
        if (st.todayCheckedIn) {
            out.ok = true;
            out.outcome = "done";
            out.credit = st.todayCredit;
            out.message = st.todayCredit > 0 ? String.format(java.util.Locale.US, "今日已签到（已领 %d 积分）", (long) st.todayCredit) : "今日已签到";
            return out;
        }
        Map<String, String> extra = new HashMap<>();
        extra.put("Accept-Language", "zh-CN");
        Http.Resp r = meterPost(a, "/v2/billing/meter/daily-checkin", extra);
        if (r.status == 401 || r.status == 403) {
            out.authFailed = true;
            out.outcome = "auth_failed";
            out.message = "登录已过期，请重新登录";
            return out;
        }
        if (r.status == -1) {
            out.outcome = "failed";
            out.retryable = true;
            out.message = "网络连接失败";
            return out;
        }
        JSONObject body = r.json();
        int code = body == null ? -1 : body.optInt("code", -1);
        String msg = body == null ? "" : Json.optStr(body, "msg", "message");
        if (r.ok && code == 0) {
            JSONObject d = body == null ? null : Json.obj(body.opt("data"));
            double credit = 0;
            if (d != null) {
                credit = Json.num(d.opt("credit")) != null ? Json.numOr(d.opt("credit"), 0) : Json.numOr(d.opt("today_credit"), 0);
            }
            out.ok = true;
            out.outcome = "claimed";
            out.credit = credit;
            out.message = credit > 0 ? String.format(java.util.Locale.US, "签到成功 +%d 积分", (long) credit) : "签到成功";
            return out;
        }
        if (code == 1001) {
            out.ok = true;
            out.outcome = "done";
            out.message = "今日已签到";
            return out;
        }
        if (code == 1002 || code == 1003) {
            out.outcome = "inactive";
            out.message = msg.isEmpty() ? "当前账号不符合签到活动条件" : msg;
            return out;
        }
        out.outcome = "failed";
        out.message = msg.isEmpty() ? String.format(java.util.Locale.US, "签到失败（HTTP %d code=%d）", r.status, code) : msg;
        return out;
    }
}

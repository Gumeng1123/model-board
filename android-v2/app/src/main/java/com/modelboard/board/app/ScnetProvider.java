package com.modelboard.board.app;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.Date;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TimeZone;

/**
 * 国家超算 SCNet：会话校验 / 每日福利活动领取 / 免费量包与 Token Plan 套餐查询。
 * 契约对应 PC 端 src/scnet.mjs。
 */
public final class ScnetProvider {
    public static final String BASE = "https://www.scnet.cn";
    private static final String CLIENT_UA = "scnet-client/4.4.1";
    private static final String WEB_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

    // ---------- 会话 ----------
    public static final class Session {
        public String token = "";        // Cookie: Token
        public String jsessionid = "";   // Cookie: jsessionid
        public String userName = "";
        public String mobile = "";

        public boolean valid() { return !token.isEmpty(); }

        public String cookieHeader() {
            StringBuilder sb = new StringBuilder();
            if (!token.isEmpty()) sb.append("Token=").append(token);
            if (!jsessionid.isEmpty()) {
                if (sb.length() > 0) sb.append("; ");
                sb.append("jsessionid=").append(jsessionid);
            }
            return sb.toString();
        }

        public JSONObject toJson() {
            JSONObject o = new JSONObject();
            try {
                o.put("token", token);
                o.put("jsessionid", jsessionid);
                o.put("userName", userName);
                o.put("mobile", mobile);
            } catch (Exception ignored) {}
            return o;
        }

        public static Session fromJson(JSONObject o) {
            Session s = new Session();
            if (o == null) return s;
            s.token = Json.str(o.opt("token"), "");
            s.jsessionid = Json.str(o.opt("jsessionid"), "");
            s.userName = Json.str(o.opt("userName"), "");
            s.mobile = Json.str(o.opt("mobile"), "");
            return s;
        }
    }

    // ---------- 活动模型 ----------
    public static final class Activity {
        public String id = "";
        public String name = "";
        public String title = "";
        public boolean hasResource = false;
        public boolean eligible = false;
        public Boolean claimed; // null=unknown, true/false
        public boolean dailyToken = false;
    }

    public static final class Pack {
        public String id = "";
        public String model = "";
        public double balance;
        public double total;
        public double remainPct;
        public String expireTime = "";
        public long expireMs;
    }

    public static final class Plan {
        public String name = "";
        public String code = "";
        public double totalAmount;
        public double usedAmount;
        public double remainAmount;
        public double remainPct;
        public String unit = "Credits";
        public String startTime = "";
        public String endTime = "";
        public long expireMs;
        public Long remainingDays;
    }

    public static final class Overview {
        public boolean bound;
        public boolean expired;
        public String error = "";
        public String userName = "";
        public String userMobile = "";
        public List<Activity> activities = new ArrayList<>();
        public int dailyCount;
        public boolean allClaimed;
        public String activitiesError = "";
        public Credits credits;
        public String creditsError = "";
        public List<Plan> tokenPlans = new ArrayList<>();
        public String tokenPlansError = "";
        public long checkedAt;
    }

    public static final class Credits {
        public double totalBalance;
        public double reportedTotalBalance;
        public double totalPurchaseCount;
        public double totalUsed;
        public List<Pack> packs = new ArrayList<>();
    }

    /** 查询结果（带会话续期） */
    public static final class Res {
        public boolean ok;
        public boolean expired;       // 401/401-code：会话失效
        public boolean networkFail;   // 网络瞬时错误
        public String error = "";
        public String outcome = "";   // scnetCheckin 专用：claimed/done/inactive/ineligible/failed/unconfirmed
        public List<Activity> activities;
        public Credits credits;
        public List<Plan> plans;
        public Session session;       // 可能含续期后的新 Cookie
        public String userName = "";
        public String userMobile = "";
        public Object raw;            // callAcx 成功时的 data 原始对象
    }

    // ---------- 工具 ----------

    /** 平台时间解析：秒/毫秒时间戳或北京时间字符串（无时区补 +08:00）。 */
    public static long parsePlatformTimestamp(Object raw) {
        if (raw == null) return 0;
        if (raw instanceof Number) {
            double n = ((Number) raw).doubleValue();
            if (n <= 0 || !Double.isFinite(n)) return 0;
            return n < 1e12 ? (long) (n * 1000) : (long) n;
        }
        String s = String.valueOf(raw).trim();
        if (s.isEmpty()) return 0;
        if (s.matches("\\d+(\\.\\d+)?")) {
            double n = Double.parseDouble(s);
            if (n <= 0) return 0;
            return n < 1e12 ? (long) (n * 1000) : (long) n;
        }
        // 2026-12-26 01:53:36 / 2026-12-26T01:53:36 → 北京时间
        try {
            String t = s.replace(' ', 'T');
            SimpleDateFormat fmt;
            if (t.matches("\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}")) {
                fmt = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.US);
            } else if (t.matches("\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}")) {
                fmt = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm", Locale.US);
            } else if (t.matches("\\d{4}-\\d{2}-\\d{2}")) {
                fmt = new SimpleDateFormat("yyyy-MM-dd", Locale.US);
            } else {
                return 0;
            }
            fmt.setTimeZone(TimeZone.getTimeZone("GMT+08:00"));
            Date d = fmt.parse(t);
            return d == null ? 0 : d.getTime();
        } catch (Exception e) {
            return 0;
        }
    }

    private static double parseNum(Object v) {
        Double d = Json.num(v);
        return (d == null || d < 0) ? 0 : d;
    }

    // ---------- HTTP 层 ----------

    private static Map<String, String> platformHeaders(Session s, boolean web, boolean hasBody) {
        Map<String, String> h = new HashMap<>();
        h.put("user-agent", web ? WEB_UA : CLIENT_UA);
        if (web) {
            h.put("referer", BASE + "/ui/acm/index.html#/login");
            h.put("origin", BASE);
        } else {
            h.put("source", "Electron");
            h.put("version", "4.4.1");
        }
        h.put("accept", "application/json, text/plain, */*");
        if (s != null && s.valid()) {
            h.put("cookie", s.cookieHeader());
            h.put("Token", s.token);
        }
        if (hasBody) h.put("content-type", "application/json;charset=UTF-8");
        return h;
    }

    private static Http.Resp platformFetch(String path, String method, Session s, String body, int timeoutMs) {
        return Http.callImpl(method, BASE + path, platformHeaders(s, false, body != null), body, timeoutMs, false);
    }

    /** 吸收 Set-Cookie 续期（max-age=0 跳过） */
    private static void absorbSetCookies(Session s, Http.Resp r) {
        if (r.setCookies == null) return;
        for (String raw : r.setCookies) {
            if (raw == null) continue;
            if (raw.toLowerCase().contains("max-age=0")) continue;
            String pair = raw.split(";")[0];
            int eq = pair.indexOf('=');
            if (eq <= 0) continue;
            String name = pair.substring(0, eq).trim();
            String value = pair.substring(eq + 1).trim();
            if (value.isEmpty()) continue;
            if ("token".equalsIgnoreCase(name)) s.token = value;
            if ("jsessionid".equalsIgnoreCase(name)) s.jsessionid = value;
        }
    }

    /** 会话校验（current-user-info），返回带 user 信息的 Res。 */
    public static Res resolveSession(Session in) {
        Res r = new Res();
        if (!in.valid()) {
            r.error = "缺少会话 Cookie 或 Token";
            return r;
        }
        Http.Resp resp = platformFetch("/acx/user/users/current-user-info?includeToken=true&refresh=true", "GET", in, null, 20000);
        absorbSetCookies(in, resp);
        r.session = in;
        JSONObject payload = resp.json();
        if (resp.status == 401 || (payload != null && "401".equals(String.valueOf(payload.opt("code"))))) {
            r.expired = true;
            r.error = "SCNet 会话已过期，请重新绑定";
            return r;
        }
        JSONObject data = payload == null ? null : Json.obj(payload.opt("data"));
        if (resp.status != 200 || data == null || payload == null || !"0".equals(String.valueOf(payload.opt("code")))) {
            r.error = payload == null ? ("验证失败（HTTP " + resp.status + "）")
                    : Json.optStr(payload, "msg", "message");
            if (r.error.isEmpty()) r.error = "验证失败（HTTP " + resp.status + "）";
            return r;
        }
        String mobile = Json.optStr(data, "mobilephoneNum");
        if (mobile.matches("(\\+86)?\\d{11}")) {
            mobile = mobile.replaceFirst("^(\\+86)?(\\d{3})\\d{4}(\\d{4})$", "$1$2****$3");
        } else {
            mobile = "";
        }
        r.ok = true;
        r.userName = Json.optStr(data, "userName", "nickName");
        if (r.userName.isEmpty()) r.userName = "SCNet 用户";
        r.userMobile = mobile;
        return r;
    }

    /** 通用 acx 调用；返回原始 JSON data（ok 时）。 */
    private static Res callAcx(Session s, String path, String method, String body, int timeoutMs) {
        Res out = new Res();
        if (!s.valid()) {
            out.error = "尚未绑定 SCNet 平台会话";
            return out;
        }
        Http.Resp resp = platformFetch("/acx" + path, method, s, body, timeoutMs);
        absorbSetCookies(s, resp);
        out.session = s;
        JSONObject payload = resp.json();
        if (resp.status == 401 || (payload != null && "401".equals(String.valueOf(payload.opt("code"))))) {
            out.expired = true;
            out.error = "SCNet 登录已过期，请重新绑定会话";
            return out;
        }
        if (resp.status != 200 || payload == null || !payload.has("code")) {
            out.error = payload == null ? ("HTTP " + resp.status)
                    : Json.optStr(payload, "message", "msg");
            if (out.error.isEmpty()) out.error = "HTTP " + resp.status;
            return out;
        }
        String code = String.valueOf(payload.opt("code"));
        if (!"0".equals(code) && !"200".equals(code)) {
            out.error = Json.optStr(payload, "message", "msg");
            if (out.error.isEmpty()) out.error = "平台返回 code=" + code;
            return out;
        }
        out.ok = true;
        out.raw = payload.opt("data");
        return out;
    }

    // ---------- 活动列表 ----------

    private static Activity normalizeActivity(JSONObject raw) {
        if (raw == null) return null;
        String id = Json.optStr(raw, "marketActivityId");
        if (id.isEmpty() || !"enable".equals(Json.optStr(raw, "status"))) return null;
        Activity a = new Activity();
        a.id = id;
        a.name = Json.optStr(raw, "activityName");
        if (a.name.isEmpty()) a.name = id;
        a.title = Json.optStr(raw, "activityGoals");
        if (a.title.isEmpty()) a.title = a.name;
        String description = Json.optStr(raw, "plainActivityContent");
        String badge = Json.optStr(raw, "contentLinkExtra");
        a.hasResource = Json.truthy(raw.opt("hasResource"));
        a.eligible = Json.truthy(raw.opt("eligible"));
        String heading = a.name + " " + a.title;
        a.dailyToken = a.hasResource && (
                badge.contains("每日")
                        || (heading.contains("每日") && (heading.toLowerCase().contains("token") || heading.contains("免费") || heading.contains("积分")))
                        || (description.contains("scnet-max") && (description.contains("每日") || description.contains("领取"))));
        return a;
    }

    private static Boolean parseClaimed(Object entry) {
        if (entry instanceof Boolean) return (Boolean) entry;
        if (!(entry instanceof JSONObject)) return null;
        JSONObject o = (JSONObject) entry;
        Object st = o.opt("status");
        if (st == null) return null;
        String v = String.valueOf(st);
        if ("0".equals(v)) return Boolean.FALSE;
        if ("20".equals(v)) return Boolean.TRUE;
        return null;
    }

    /** 查活动列表与领取状态；失败返回 ok=false。 */
    public static Res fetchActivities(Session s) {
        List<Activity> all = new ArrayList<>();
        java.util.Set<String> seen = new java.util.HashSet<>();
        for (int page = 1; page <= 10; page++) {
            JSONObject body = new JSONObject();
            try {
                body.put("activityName", "");
                body.put("activityType", "clientActivity");
                body.put("createBy", "");
                body.put("endTime", "");
                body.put("page", page);
                body.put("size", 20);
                body.put("startTime", "");
                body.put("status", "enable");
                body.put("timeType", "activityTime");
            } catch (Exception ignored) {}
            Res r = callAcx(s, "/operation/market/activity/published/list", "POST", body.toString(), 20000);
            if (!r.ok) return r;
            JSONObject d = Json.obj(r.raw);
            JSONArray records = d == null ? null : d.optJSONArray("records");
            if (records == null) {
                Res bad = new Res();
                bad.error = "活动列表返回格式异常";
                return bad;
            }
            for (int i = 0; i < records.length(); i++) {
                Activity a = normalizeActivity(Json.obj(records.opt(i)));
                if (a == null || seen.contains(a.id)) continue;
                seen.add(a.id);
                all.add(a);
            }
            double pages = Json.numOr(d.opt("pages"), 0);
            if (pages <= 0 || page >= (int) pages) break;
        }
        for (Activity a : all) {
            Res q = callAcx(s, "/market/coupon/redeem-status", "POST",
                    "{ \"activityCode\": \"" + a.id + "\" }", 20000);
            Boolean claimed = null;
            if (q.ok && q.raw != null) {
                JSONObject d = Json.obj(q.raw);
                if (d != null) {
                    JSONArray list = d.optJSONArray("activityStatusList");
                    if (list != null) {
                        for (int i = 0; i < list.length(); i++) {
                            JSONObject m = Json.obj(list.opt(i));
                            if (m != null && a.id.equals(Json.optStr(m, "activityCode"))) {
                                claimed = parseClaimed(m);
                                break;
                            }
                        }
                    } else {
                        claimed = parseClaimed(d);
                    }
                }
            }
            a.claimed = claimed;
        }
        Res out = new Res();
        out.ok = true;
        out.activities = all;
        out.session = s;
        return out;
    }

    // ---------- 免费量包与套餐 ----------

    public static Res fetchScnetCredits(Session s) {
        Res g = callAcx(s, "/user/customer/group/curuser-group-list?start=0&limit=9999", "GET", null, 15000);
        if (!g.ok) return g;
        JSONArray groups = null;
        Object gd = g.raw;
        if (gd instanceof JSONArray) groups = (JSONArray) gd;
        else if (gd instanceof JSONObject) {
            groups = ((JSONObject) gd).optJSONArray("records");
            if (groups == null) groups = ((JSONObject) gd).optJSONArray("list");
        }
        String accountId = "";
        if (groups != null) {
            JSONObject leader = null;
            for (int i = 0; i < groups.length(); i++) {
                JSONObject gi = Json.obj(groups.opt(i));
                if (gi == null) continue;
                if ("Leader".equals(Json.optStr(gi, "isGroupLeader"))) { leader = gi; break; }
                if (leader == null) leader = gi;
            }
            if (leader != null) {
                Object aid = leader.opt("accountId");
                if (aid != null) accountId = String.valueOf(aid).trim();
            }
        }
        if (accountId.isEmpty()) {
            Res bad = new Res();
            bad.error = "未找到平台账户 ID";
            return bad;
        }
        Res stat = callAcx(s, "/charge/account/llmapi/resource/list/statistics", "POST",
                "{ \"accountId\": \"" + accountId + "\" }", 15000);
        if (!stat.ok) return stat;
        JSONObject d = Json.obj(stat.raw);
        JSONArray rawList = null;
        if (d != null) {
            rawList = d.optJSONArray("records");
            if (rawList == null) rawList = d.optJSONArray("list");
        } else if (stat.raw instanceof JSONArray) {
            rawList = (JSONArray) stat.raw;
        }
        Credits cr = new Credits();
        long now = System.currentTimeMillis();
        List<Pack> all = new ArrayList<>();
        if (rawList != null) {
            for (int i = 0; i < rawList.length(); i++) {
                JSONObject it = Json.obj(rawList.opt(i));
                if (it == null || !"enable".equals(Json.optStr(it, "status"))) continue;
                Pack p = new Pack();
                p.id = Json.optStr(it, "id");
                p.model = Json.optStr(it, "resourceId");
                if (p.model.isEmpty()) p.model = "未知模型";
                p.balance = parseNum(it.opt("balance"));
                p.total = parseNum(it.opt("purchaseCount"));
                p.remainPct = p.total > 0 ? Math.min(100, Math.max(0, Math.round(p.balance / p.total * 100))) : (p.balance > 0 ? 100 : 0);
                String et = Json.optStr(it, "expireTime");
                p.expireTime = et.length() > 16 ? et.substring(0, 16) : et;
                p.expireMs = parsePlatformTimestamp(it.opt("expireTime"));
                if (p.expireMs > 0 && p.expireMs <= now) continue; // 已过期
                all.add(p);
            }
        }
        all.sort((a, b) -> {
            int ba = a.balance > 0 ? 1 : 0, bb = b.balance > 0 ? 1 : 0;
            if (ba != bb) return bb - ba;
            return Long.compare(a.expireMs > 0 ? a.expireMs : Long.MAX_VALUE, b.expireMs > 0 ? b.expireMs : Long.MAX_VALUE);
        });
        double activeSum = 0;
        for (Pack p : all) if (p.balance > 0) activeSum += p.balance;
        activeSum = Json.round3(activeSum);
        cr.totalBalance = activeSum;
        cr.reportedTotalBalance = d != null && Json.num(d.opt("totalBalance")) != null ? Json.numOr(d.opt("totalBalance"), 0) : activeSum;
        cr.totalPurchaseCount = d != null && Json.num(d.opt("totalPurchaseCount")) != null
                ? Json.numOr(d.opt("totalPurchaseCount"), 0)
                : sumTotals(all);
        cr.totalUsed = d != null ? Json.numOr(d.opt("totalUsed"), 0) : 0;
        cr.packs = all;
        Res out = new Res();
        out.ok = true;
        out.credits = cr;
        out.session = s;
        return out;
    }

    private static double sumTotals(List<Pack> all) {
        double s = 0;
        for (Pack p : all) s += p.total;
        return s;
    }

    public static Res fetchScnetTokenPlans(Session s) {
        Res r = callAcx(s, "/charge/account/currentuser/tokenplan/list", "GET", null, 15000);
        if (!r.ok) return r;
        JSONArray rawList = null;
        if (r.raw instanceof JSONArray) rawList = (JSONArray) r.raw;
        else if (r.raw instanceof JSONObject) {
            rawList = ((JSONObject) r.raw).optJSONArray("records");
            if (rawList == null) rawList = ((JSONObject) r.raw).optJSONArray("list");
        }
        List<Plan> plans = new ArrayList<>();
        long now = System.currentTimeMillis();
        if (rawList != null) {
            for (int i = 0; i < rawList.length(); i++) {
                JSONObject it = Json.obj(rawList.opt(i));
                if (it == null) continue;
                Plan p = new Plan();
                p.name = Json.optStr(it, "name");
                if (p.name.isEmpty()) p.name = "Token Plan 套餐";
                p.code = Json.optStr(it, "resourceId");
                p.totalAmount = Json.numOr(it.opt("totalAmount"), 0);
                double used = Math.max(0, Json.numOr(it.opt("usedAmount"), 0));
                p.usedAmount = Json.round3(used);
                p.remainAmount = Json.round3(Math.max(0, p.totalAmount - used));
                p.remainPct = p.totalAmount > 0 ? Math.min(100, Math.max(0, Math.round(p.remainAmount / p.totalAmount * 1000) / 10.0)) : 0;
                p.unit = Json.optStr(it, "unit");
                if (p.unit.isEmpty()) p.unit = "Credits";
                p.startTime = strSlice(Json.optStr(it, "minValidTime"), 19);
                p.endTime = strSlice(Json.optStr(it, "maxExpireTime"), 19);
                p.expireMs = parsePlatformTimestamp(it.opt("maxExpireTime"));
                if (p.expireMs > 0) p.remainingDays = Math.max(0, (long) Math.ceil((p.expireMs - now) / 86400000.0));
                boolean active = "enable".equals(Json.optStr(it, "status")) && !(p.expireMs > 0 && p.expireMs <= now);
                if (active) plans.add(p);
            }
        }
        plans.sort((a, b) -> Long.compare(a.expireMs > 0 ? a.expireMs : Long.MAX_VALUE, b.expireMs > 0 ? b.expireMs : Long.MAX_VALUE));
        Res out = new Res();
        out.ok = true;
        out.plans = plans;
        out.session = s;
        return out;
    }

    private static String strSlice(String v, int n) {
        return v.length() > n ? v.substring(0, n) : v;
    }

    // ---------- 签到 ----------

    private static final class ClaimOutcome {
        boolean ok;
        String outcome;
        String error = "";
    }

    private static ClaimOutcome claimOne(Session s, String activityId) {
        ClaimOutcome out = new ClaimOutcome();
        Res c = callAcx(s, "/market/coupon/claim-and-redeem", "POST",
                "{ \"activityCode\": \"" + activityId + "\" }", 20000);
        // 领取后复查 redeem-status；严格 status=20 才算成功
        for (long delay : new long[]{250, 500}) {
            try { Thread.sleep(delay); } catch (InterruptedException ignored) {}
            Res q = callAcx(s, "/market/coupon/redeem-status", "POST",
                    "{ \"activityCode\": \"" + activityId + "\" }", 20000);
            if (q.ok && q.raw != null) {
                JSONObject d = Json.obj(q.raw);
                Boolean claimed = null;
                if (d != null) {
                    JSONArray list = d.optJSONArray("activityStatusList");
                    if (list != null) {
                        for (int i = 0; i < list.length(); i++) {
                            JSONObject m = Json.obj(list.opt(i));
                            if (m != null && activityId.equals(Json.optStr(m, "activityCode"))) {
                                claimed = parseClaimed(m);
                                break;
                            }
                        }
                    } else {
                        claimed = parseClaimed(d);
                    }
                }
                if (Boolean.TRUE.equals(claimed)) {
                    out.ok = true;
                    out.outcome = "claimed";
                    return out;
                }
            }
        }
        if (!c.ok) {
            out.outcome = "failed";
            out.error = c.error.isEmpty() ? "领取请求失败" : c.error;
            return out;
        }
        out.outcome = "unconfirmed";
        out.error = "领取请求已提交，但状态复核未确认到账";
        return out;
    }

    /** SCNet 签到（多活动领取 + 严格复核），契约对应 scnetCheckin。 */
    public static Res scnetCheckin(Session s) {
        Res out = new Res();
        if (!s.valid()) {
            out.outcome = "ineligible";
            out.error = "尚未绑定 SCNet 平台会话";
            return out;
        }
        Res rs = resolveSession(s);
        if (!rs.ok) {
            out.outcome = rs.expired ? "failed" : "failed";
            out.error = rs.error;
            out.expired = rs.expired;
            return out;
        }
        Res pub = fetchActivities(s);
        if (!pub.ok) {
            out.outcome = "failed";
            out.error = pub.error.isEmpty() ? "查询 SCNet 活动失败" : pub.error;
            return out;
        }
        if (pub.activities.isEmpty()) {
            out.ok = true;
            out.outcome = "inactive";
            out.error = "当前没有进行中的 SCNet 每日免费活动";
            return out;
        }
        List<Activity> targets = new ArrayList<>();
        for (Activity a : pub.activities) if (a.hasResource && a.eligible) targets.add(a);
        if (targets.isEmpty()) {
            out.outcome = "ineligible";
            out.error = "当前账号没有可领取的 SCNet 活动资格";
            return out;
        }
        boolean anyDaily = false;
        for (Activity a : targets) if (a.dailyToken) anyDaily = true;
        List<Activity> pool = new ArrayList<>();
        for (Activity a : targets) if (!anyDaily || a.dailyToken) pool.add(a);
        // unknown 状态先复查一次
        boolean hasUnknown = false;
        for (Activity a : pool) if (a.claimed == null) hasUnknown = true;
        if (hasUnknown) {
            try { Thread.sleep(250); } catch (InterruptedException ignored) {}
            Res retry = fetchActivities(s);
            if (retry.ok) {
                java.util.Map<String, Activity> byId = new HashMap<>();
                for (Activity a : retry.activities) byId.put(a.id, a);
                for (int i = 0; i < pool.size(); i++) {
                    Activity upd = byId.get(pool.get(i).id);
                    if (upd != null) pool.set(i, upd);
                }
            }
        }
        int claimedCount = 0;
        List<String> errors = new ArrayList<>();
        for (Activity act : pool) {
            if (Boolean.TRUE.equals(act.claimed)) continue;
            ClaimOutcome r = claimOne(s, act.id);
            if (r.ok && "claimed".equals(r.outcome)) claimedCount++;
            else errors.add(act.name + "：" + (r.error == null ? "领取状态未确认" : r.error));
        }
        Res after = fetchActivities(s);
        if (!after.ok) {
            out.outcome = "failed";
            out.error = errors.isEmpty() ? "签到后状态复核失败" : join(errors, "；");
            return out;
        }
        java.util.Map<String, Activity> afterMap = new HashMap<>();
        for (Activity a : after.activities) afterMap.put(a.id, a);
        List<String> notConfirmed = new ArrayList<>();
        for (Activity act : pool) {
            Activity upd = afterMap.get(act.id);
            if (upd == null || !Boolean.TRUE.equals(upd.claimed)) notConfirmed.add(act.name);
        }
        if (!errors.isEmpty() || !notConfirmed.isEmpty()) {
            out.outcome = notConfirmed.isEmpty() ? "failed" : "unconfirmed";
            out.error = errors.isEmpty() ? ("部分活动领取状态未确认：" + join(notConfirmed, "、")) : join(errors, "；");
            return out;
        }
        out.ok = true;
        out.outcome = claimedCount > 0 ? "claimed" : "done";
        out.error = claimedCount > 0 ? ("已领取 " + claimedCount + " 项 SCNet 免费 Tokens 活动") : "今日 SCNet 活动均已领取";
        out.session = s;
        return out;
    }

    static String join(List<String> list, String sep) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < list.size(); i++) {
            if (i > 0) sb.append(sep);
            sb.append(list.get(i));
        }
        return sb.toString();
    }
}

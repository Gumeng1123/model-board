package com.modelboard.board.app;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Calendar;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * 豆包工作（Doubao Work）官方只读接口：额度概览与签到状态查询。
 * 独立版无桌面客户端，签到仅状态展示 + 到点通知提醒。
 * 契约对应 PC 端 src/doubao.mjs。
 */
public final class DoubaoProvider {
    public static final String GROUP_DEFAULT = "pc_incentive_task_mvp_v3";
    public static final int LOGIN_INVALID = 710012001;
    private static final String UA_PC = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.7727.149 Safari/537.36";

    public static final class Session {
        public String cookieHeader = "";
        public String userAgent = "";
        public String appId = "1044603";

        public JSONObject toJson() {
            JSONObject o = new JSONObject();
            try {
                o.put("cookieHeader", cookieHeader);
                o.put("userAgent", userAgent);
                o.put("appId", appId);
            } catch (Exception ignored) {}
            return o;
        }

        public static Session fromJson(JSONObject o) {
            Session s = new Session();
            if (o == null) return s;
            s.cookieHeader = Json.optStr(o, "cookieHeader");
            s.userAgent = Json.optStr(o, "userAgent");
            s.appId = Json.optStr(o, "appId");
            if (s.appId.isEmpty()) s.appId = "1044603";
            return s;
        }
    }

    public static final class Batch {
        public String label = "";
        public double remain;
        public double total;
        public double used;
        public Long expireMs;
        public String unit = "额度";
    }

    public static final class OverviewRes {
        public boolean ok;
        public boolean authInvalid;
        public String error = "";
        public List<Batch> batches = new ArrayList<>();
        public double totalRemain;
        public String plan = "";
    }

    public static final class CheckinStatusRes {
        public boolean ok;
        public boolean active;
        public boolean checked;
        public boolean noTask;
        public double credit = 200;
        public double continuousDays;
        public double totalAmount;
        public String group = "";
        public String error = "";
        public String message = "";
    }

    public static String cookieVal(String cookieHeader, String name) {
        if (cookieHeader == null) return "";
        for (String part : cookieHeader.split(";")) {
            int i = part.indexOf('=');
            if (i < 0) continue;
            if (part.substring(0, i).trim().equals(name)) return part.substring(i + 1).trim();
        }
        return "";
    }

    private static Map<String, String> baseQ(Session session) {
        Map<String, String> q = new HashMap<>();
        q.put("version_code", "20800");
        q.put("language", "zh");
        q.put("device_platform", "web");
        q.put("doubao_device_platform", "web");
        q.put("os", "");
        q.put("pkg_type", "release_version");
        q.put("device_id", "");
        q.put("pc_version", "2.41.16");
        q.put("doubao_pc_version", "5.78.16");
        q.put("region", "");
        q.put("sys_region", "");
        q.put("samantha_web", "1");
        q.put("web_platform", "desktop");
        q.put("use-olympus-account", "1");
        q.put("aid", session.appId == null ? "497858" : session.appId);
        q.put("real_aid", session.appId == null ? "497858" : session.appId);
        String webId = cookieVal(session.cookieHeader, "s_v_web_id");
        if (webId.isEmpty()) webId = cookieVal(session.cookieHeader, "web_id");
        if (!webId.isEmpty()) {
            q.put("web_id", webId);
            q.put("tea_uuid", webId);
        }
        return q;
    }

    private static String buildUrl(String pathname, Session session) {
        StringBuilder sb = new StringBuilder("https://www.doubao.com").append(pathname).append("?");
        boolean first = true;
        for (Map.Entry<String, String> e : baseQ(session).entrySet()) {
            if (!first) sb.append('&');
            first = false;
            try {
                sb.append(java.net.URLEncoder.encode(e.getKey(), "UTF-8")).append('=')
                        .append(java.net.URLEncoder.encode(e.getValue() == null ? "" : e.getValue(), "UTF-8"));
            } catch (Exception ignored) {}
        }
        return sb.toString();
    }

    private static Map<String, String> postHeaders(Session s, String referer) {
        Map<String, String> h = new HashMap<>();
        h.put("Cookie", s.cookieHeader);
        h.put("Origin", "https://www.doubao.com");
        h.put("Referer", referer);
        h.put("Agw-Js-Conv", "str");
        h.put("Accept", "application/json, text/plain, */*");
        h.put("Content-Type", "application/json");
        h.put("User-Agent", s.userAgent != null && !s.userAgent.isEmpty() ? s.userAgent : UA_PC);
        return h;
    }

    private static Http.Resp doubaoPost(Session s, String pathname, String body) {
        return Http.post(buildUrl(pathname, s), postHeaders(s, "https://www.doubao.com/pc/agent-explore"), body, 20000);
    }

    private static double numAmount(Object v) {
        if (v == null) return 0;
        String s = String.valueOf(v).trim();
        if (s.isEmpty()) return 0;
        try {
            return Double.parseDouble(s.replace(",", ""));
        } catch (NumberFormatException e) {
            return 0;
        }
    }

    /** overview 的 incentive_quota_entitlements 解析（只统计仍有剩余且未过期的批次）。 */
    public static List<Batch> parseOverviewBatches(JSONObject payload, long now) {
        List<Batch> out = new ArrayList<>();
        if (payload == null) return out;
        JSONObject data = Json.obj(payload.opt("data"));
        if (data == null) data = payload;
        org.json.JSONArray list = data.optJSONArray("incentive_quota_entitlements");
        if (list == null) {
            JSONObject qbo = Json.obj(data.opt("quota_balance_overview"));
            list = qbo == null ? null : qbo.optJSONArray("top_items");
        }
        if (list == null) return out;
        for (int i = 0; i < list.length(); i++) {
            JSONObject row = Json.obj(list.opt(i));
            if (row == null) continue;
            long endMs = (long) Json.numOr(row.opt("end_time"), 0);
            if (endMs > 0 && endMs < 1e12) endMs *= 1000;
            if (endMs > 0 && endMs <= now) continue;
            double total = numAmount(row.opt("total_amount"));
            double used = numAmount(row.opt("used_amount"));
            boolean hasRemain = row.has("remain_amount") && !row.isNull("remain_amount")
                    && String.valueOf(row.opt("remain_amount")).trim().length() > 0;
            double remain = hasRemain ? Json.round2(numAmount(row.opt("remain_amount")))
                    : Json.round2(Math.max(0, total - used));
            String display = Json.optStr(row, "display_name");
            if (display.isEmpty()) {
                JSONObject disp = Json.obj(row.opt("display"));
                if (disp != null) {
                    display = Json.optStr(disp, "title", "product_name");
                }
            }
            Batch b = new Batch();
            b.label = display.isEmpty() ? "赠送额度" : display;
            b.remain = remain;
            b.total = Json.round2(total);
            b.used = Json.round2(used);
            b.expireMs = endMs > 0 ? endMs : null;
            out.add(b);
        }
        return out;
    }

    /** 会员额度概览（对应 fetchDoubaoOverview）。 */
    public static OverviewRes fetchOverview(Session s) {
        OverviewRes out = new OverviewRes();
        if (s.cookieHeader == null || s.cookieHeader.trim().isEmpty()) {
            out.error = "缺少豆包 Cookie 会话";
            return out;
        }
        Map<String, String> h = postHeaders(s, "https://www.doubao.com/chat/");
        h.put("Accept", "application/json");
        String body = "{ \"product_line\": \"membership\" }";
        Http.Resp r = Http.post(buildUrl("/alice/commerce/sale/subscription/overview/", s), h, body, 15000);
        if (r.status == -1) {
            out.error = "豆包接口连接失败";
            return out;
        }
        JSONObject j = r.json();
        if (r.ok && j != null && j.optInt("code", 0) == 0 && Json.obj(j.opt("data")) != null) {
            JSONObject d = Json.obj(j.opt("data"));
            out.ok = true;
            out.batches = parseOverviewBatches(j, System.currentTimeMillis());
            double sum = 0;
            for (Batch b : out.batches) sum += b.remain;
            JSONObject qbo = Json.obj(d.opt("quota_balance_overview"));
            if (qbo != null && qbo.has("total_remaining_amount")) {
                out.totalRemain = Json.round2(numAmount(qbo.opt("total_remaining_amount")));
            } else {
                out.totalRemain = Json.round2(sum);
            }
            JSONObject sub = Json.obj(d.opt("current_subscription"));
            if (sub != null) {
                JSONObject disp = Json.obj(sub.opt("display"));
                if (disp != null) {
                    out.plan = Json.optStr(disp, "short_name", "product_name");
                }
            }
            return out;
        }
        int code = j == null ? -1 : j.optInt("code", -1);
        if (code == LOGIN_INVALID) out.authInvalid = true;
        out.error = String.format(java.util.Locale.US, "豆包额度接口返回异常（HTTP %d, code=%d）", r.status, code);
        return out;
    }

    /** 每日签到活动状态（对应 fetchDoubaoCheckinStatus）。 */
    public static CheckinStatusRes fetchCheckinStatus(Session s) {
        CheckinStatusRes out = new CheckinStatusRes();
        if (s.cookieHeader == null || s.cookieHeader.trim().isEmpty()) {
            out.error = "未登录豆包工作";
            return out;
        }
        try {
            Http.Resp l = doubaoPost(s, "/alice/user/launch", "{}");
            JSONObject lj = l.json();
            if (lj != null && lj.optInt("code", 0) == LOGIN_INVALID) {
                out.error = "豆包登录已过期，请重新扫码登录";
                return out;
            }
            JSONObject ld = lj == null ? null : Json.obj(lj.opt("data"));
            JSONObject camp = ld == null ? null : Json.obj(ld.opt("ug_campaign_info"));
            String group = camp == null ? GROUP_DEFAULT : Json.optStr(camp, "campaign_group_code");
            if (group.isEmpty()) group = GROUP_DEFAULT;
            Http.Resp d = doubaoPost(s, "/alice/ug/campaign/v3/detail/",
                    "{ \"campaign_group_code\": \"" + group + "\" }");
            if (d.status == -1) {
                out.error = "豆包任务面板请求失败（网络异常）";
                return out;
            }
            JSONObject dj = d.json();
            if (dj == null) {
                out.error = "豆包任务面板请求失败（HTTP " + d.status + "）";
                return out;
            }
            int code = dj.optInt("code", -1);
            if (code == LOGIN_INVALID) {
                out.error = "豆包登录已过期，请重新扫码登录";
                return out;
            }
            if (code != 0) {
                String msg = Json.optStr(dj, "message", "msg");
                out.error = msg.isEmpty() ? String.format(java.util.Locale.US, "任务面板返回异常（code %d）", code) : msg;
                return out;
            }
            JSONObject dd = Json.obj(dj.opt("data"));
            org.json.JSONArray tasks = dd == null ? null : dd.optJSONArray("tasks");
            JSONObject task = null;
            if (tasks != null) {
                for (int i = 0; i < tasks.length(); i++) {
                    JSONObject t = Json.obj(tasks.opt(i));
                    if (t != null && "daily_signin".equals(Json.optStr(t, "task_kind"))) {
                        task = t;
                        break;
                    }
                }
            }
            double totalAmount = 0;
            if (dd != null) {
                JSONObject prog = Json.obj(dd.opt("progress"));
                if (prog != null) totalAmount = numAmount(prog.opt("total_amount"));
            }
            out.group = group;
            out.totalAmount = totalAmount;
            if (task == null) {
                out.ok = true;
                out.noTask = true;
                out.message = "当前账号无「每日签到」任务（工作版/飞书企业号不含此玩法）";
                return out;
            }
            JSONObject c = Json.obj(task.opt("daily_checkin"));
            out.ok = true;
            out.active = true;
            out.checked = c != null && Json.truthy(c.opt("checked_in_today"));
            double credit = 0;
            if (c != null) {
                JSONObject rw = Json.obj(c.opt("reward"));
                if (rw != null) credit = numAmount(rw.opt("reward_amount"));
            }
            out.credit = credit > 0 ? credit : 200;
            out.continuousDays = c == null ? 0 : numAmount(c.opt("continuous_days"));
            return out;
        } catch (Exception e) {
            out.error = "查询签到活动失败";
            return out;
        }
    }

    /** 账号身份（uid + 昵称），多级回退（对应 fetchDoubaoAccountIdentity）。 */
    public static String[] fetchIdentity(Session s) {
        String[] out = {"", ""}; // uid, name
        try {
            Http.Resp l = doubaoPost(s, "/alice/user/launch", "{}");
            JSONObject lj = l.json();
            JSONObject ld = lj == null ? null : Json.obj(lj.opt("data"));
            JSONObject u = ld == null ? null : (Json.obj(ld.opt("user_info")) != null ? Json.obj(ld.opt("user_info")) : Json.obj(ld.opt("user")));
            if (u != null) {
                String uid = firstNonEmpty(Json.optStr(u, "user_id_str"), Json.optStr(u, "user_id"), Json.optStr(u, "uid"), Json.optStr(u, "id"));
                String name = firstNonEmpty(Json.optStr(u, "name"), Json.optStr(u, "nickname"), Json.optStr(u, "screen_name"), Json.optStr(u, "user_name"));
                if (!name.isEmpty() || !uid.isEmpty()) {
                    out[0] = uid;
                    out[1] = name.trim();
                    return out;
                }
            }
        } catch (Exception ignored) {}
        try {
            Map<String, String> h = new HashMap<>();
            h.put("Cookie", s.cookieHeader);
            h.put("Accept", "application/json");
            h.put("User-Agent", UA_PC);
            Http.Resp r = Http.get("https://www.doubao.com/passport/web/account/info/?aid=582478", h, 8000);
            JSONObject j = r.json();
            JSONObject d = j == null ? null : Json.obj(j.opt("data"));
            if (d != null) {
                String uid = firstNonEmpty(Json.optStr(d, "user_id_str"), Json.optStr(d, "user_id"), Json.optStr(d, "uid"), Json.optStr(d, "id"));
                String name = firstNonEmpty(Json.optStr(d, "name"), Json.optStr(d, "nickname"), Json.optStr(d, "screen_name"));
                if (!uid.isEmpty() || !name.isEmpty()) {
                    out[0] = uid;
                    out[1] = name.trim();
                    return out;
                }
            }
        } catch (Exception ignored) {}
        String sid = cookieVal(s.cookieHeader, "sessionid");
        out[1] = sid.isEmpty() ? "豆包工作账号" : "豆包账号 ·" + sid.substring(Math.max(0, sid.length() - 4));
        return out;
    }

    private static String firstNonEmpty(String... vals) {
        for (String v : vals) if (v != null && !v.trim().isEmpty()) return v.trim();
        return "";
    }

    /** dateOnly 到期解析（蚂蚁 Mass 用，2026-12-31 → 当日 23:59:59 本地时间）。 */
    public static long dateOnlyExpireMs(String dateStr) {
        if (dateStr == null) return 0;
        java.util.regex.Matcher m = java.util.regex.Pattern
                .compile("^(\\d{4})-(\\d{1,2})-(\\d{1,2})").matcher(dateStr.trim());
        if (!m.find()) return 0;
        Calendar c = Calendar.getInstance();
        c.set(Integer.parseInt(m.group(1)), Integer.parseInt(m.group(2)) - 1, Integer.parseInt(m.group(3)), 23, 59, 59);
        c.set(Calendar.MILLISECOND, 0);
        return c.getTimeInMillis();
    }
}

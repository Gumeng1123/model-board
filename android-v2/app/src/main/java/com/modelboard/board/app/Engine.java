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
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 独立引擎：直接调用六渠道官方接口构建快照，执行签到并管理 401 续期。
 * 语义对应 PC 端 board.mjs buildSnapshot / runCheckin 与 login-board.mjs load*Account。
 */
public final class Engine {
    public static final class Item {
        public String label = "";
        public double remain;
        public Long expireMs;
        public String unit = "credits";
        public String account = "";
    }

    public static final class ExpirySummary {
        public String title = "";
        public String unit = "";
        public double totalRemain;
        public List<Item> items = new ArrayList<>();
        public Item nearest;      // 最近到期且未过期
        public long nearestExpireMs;
        public double nearestRemain;
        public Item earliest;     // 最远到期（用于显示最长有效期）
    }

    /** 到期汇总（对应 buildExpirySummary 的核心字段）。 */
    public static ExpirySummary buildExpirySummary(List<Item> items, String title, String unit) {
        ExpirySummary s = new ExpirySummary();
        s.title = title;
        s.unit = unit;
        if (items == null || items.isEmpty()) return s;
        long now = System.currentTimeMillis();
        List<Item> alive = new ArrayList<>();
        for (Item it : items) {
            if (it.remain <= 0) continue;
            if (it.expireMs != null && it.expireMs > 0 && it.expireMs <= now) continue;
            alive.add(it);
            s.totalRemain += it.remain;
        }
        if (alive.isEmpty()) return s;
        s.items = alive;
        alive.sort((a, b) -> Long.compare(a.expireMs != null ? a.expireMs : Long.MAX_VALUE,
                b.expireMs != null ? b.expireMs : Long.MAX_VALUE));
        for (Item it : alive) {
            if (it.expireMs != null && it.expireMs > 0) { s.nearest = it; s.nearestExpireMs = it.expireMs; s.nearestRemain = it.remain; break; }
        }
        s.earliest = alive.get(alive.size() - 1);
        return s;
    }

    // ---------- 账号加载结果 ----------

    public static final class AccState {
        public List<Item> items = new ArrayList<>();
        public double remainTotal;
        public String quotaError = "";
        public String checkinState = "unknown"; // done|pending|inactive|failed|unknown|none
        public String checkinLabel = "待核对";
        public String checkinText = "";
        public double checkinCredit;
        public String label = "";
        public String plan = "";
    }

    public static final class Group {
        public String key = "";
        public String provider = "";
        public String title = "";
        public String icon = "";
        public String kind = "subscription";
        public boolean checkinSupported = true;
        public String checkinHint = "";
        public List<AccState> accounts = new ArrayList<>();
        public List<ExpirySummary> expiry = new ArrayList<>();
        public String error = "";
        // SCNet 专属
        public ScnetProvider.Overview scnetState;
        public String scnetClaimedState = "";
        public String scnetClaimedLabel = "";
        public String scnetClaimedText = "";
        // Mass 专属
        public MassProvider.Credits massCredits;
        public boolean massBound;
        public boolean massExpired;
        public String massError = "";
        public double massTotalRemaining;
        public int summaryCount;
        public int summaryChecked;
    }

    public interface SnapshotListener { void onSnapshot(JSONObject snap); }

    private final AccountStore store;
    private final ExecutorService pool = Executors.newSingleThreadExecutor();
    private volatile JSONObject lastSnapshot;
    private volatile SnapshotListener listener;
    private volatile boolean refreshing;
    private final Map<String, Long> oauthCacheAt = new HashMap<>();
    private final Map<String, AccState> oauthCache = new HashMap<>();

    public Engine(AccountStore store) {
        this.store = store;
    }

    public void setListener(SnapshotListener l) {
        listener = l;
    }

    public JSONObject lastSnapshot() {
        return lastSnapshot;
    }

    /** 直接发布快照（同步刷新路径）。 */
    public void publishSnapshot(JSONObject snap) {
        lastSnapshot = snap;
        SnapshotListener l = listener;
        if (l != null) l.onSnapshot(snap);
    }

    public boolean isRefreshing() {
        return refreshing;
    }

    /** 异步刷新快照（后台线程执行，回调主线程由调用方处理）。 */
    public void refreshAsync(final boolean force) {
        if (refreshing) return;
        refreshing = true;
        pool.execute(() -> {
            JSONObject snap;
            try {
                snap = buildSnapshot(force);
            } catch (Exception e) {
                snap = new JSONObject();
                try { snap.put("error", String.valueOf(e.getMessage())); } catch (Exception ignored) {}
            }
            refreshing = false;
            lastSnapshot = snap;
            SnapshotListener l = listener;
            if (l != null) l.onSnapshot(snap);
        });
    }

    // ---------- WorkBuddy 账号加载（带 401 续期与串行化） ----------

    private AccState loadWbAccount(AccountStore.Entry entry, String realm, boolean force) {
        String ckKey = entry.platform + ":" + entry.id;
        Long at = oauthCacheAt.get(ckKey);
        AccState cached = oauthCache.get(ckKey);
        if (!force && cached != null && at != null && System.currentTimeMillis() - at < 180_000) return cached;

        WorkBuddyProvider.Auth auth = WorkBuddyProvider.Auth.fromJson(entry.auth);
        auth.provider = entry.platform;

        WorkBuddyProvider.MeterRes pkg = WorkBuddyProvider.fetchPackages(auth, realm);
        boolean refreshed = false;
        if (!pkg.ok && pkg.authInvalid && !auth.refresh.isEmpty()) {
            try {
                auth = rotateToken(entry.platform, entry.id, auth);
                refreshed = true;
                pkg = WorkBuddyProvider.fetchPackages(auth, realm);
            } catch (Exception e) {
                pkg = new WorkBuddyProvider.MeterRes();
                pkg.error = "Token 续期失败：" + e.getMessage();
            }
        }

        WorkBuddyProvider.CheckinStatus st = WorkBuddyProvider.fetchCheckinStatus(auth);
        if (!st.ok && st.invalidToken && !auth.refresh.isEmpty() && !refreshed) {
            try {
                auth = rotateToken(entry.platform, entry.id, auth);
                pkg = WorkBuddyProvider.fetchPackages(auth, realm);
                st = WorkBuddyProvider.fetchCheckinStatus(auth);
            } catch (Exception ignored) {}
        }

        AccState data = new AccState();
        data.label = entry.label;
        if (st.ok) {
            if (!st.active) {
                data.checkinState = "inactive";
                data.checkinLabel = "未开启";
                data.checkinText = "平台签到活动当前未开启";
            } else if (st.todayCheckedIn) {
                data.checkinState = "done";
                data.checkinLabel = "已签到";
                data.checkinText = st.todayCredit > 0 ? String.format(Locale.US, "今日已签到 · 已领 %d 积分", (long) st.todayCredit) : "今日已签到";
                data.checkinCredit = st.todayCredit;
            } else {
                data.checkinState = "pending";
                data.checkinLabel = "待签到";
                data.checkinText = st.dailyCredit > 0 ? String.format(Locale.US, "今日签到可领 %d 积分", (long) st.dailyCredit) : "今日尚未签到";
            }
        } else if (st.invalidToken) {
            data.checkinState = "failed";
            data.checkinLabel = "登录失效";
            data.checkinText = "登录已过期，请在「账号」页重新授权";
        } else {
            data.checkinState = "unknown";
            data.checkinLabel = "待核对";
            data.checkinText = "签到状态查询暂时失败（" + (st.error.isEmpty() ? "网络异常" : st.error) + "），可点击「签到 / 核对」重试";
        }
        for (WorkBuddyProvider.Pkg p : pkg.packages) {
            if (p.remain <= 0) continue;
            Item it = new Item();
            it.label = p.label.isEmpty() ? "赠送额度" : p.label;
            it.remain = p.remain;
            it.expireMs = p.expireMs;
            it.unit = "credits";
            it.account = store.list(entry.platform).size() > 1 ? AccountStore.mask(entry.label) : "";
            data.items.add(it);
        }
        for (Item it : data.items) data.remainTotal += it.remain;
        data.remainTotal = Json.round2(data.remainTotal);
        data.quotaError = pkg.ok ? "" : (pkg.error.isEmpty() ? "额度查询失败" : pkg.error);
        oauthCache.put(ckKey, data);
        oauthCacheAt.put(ckKey, System.currentTimeMillis());
        return data;
    }

    /** 串行化 token 轮换（简化：单线程引擎池已保证串行；刷新后立即落盘）。 */
    private WorkBuddyProvider.Auth rotateToken(String platform, String accountId, WorkBuddyProvider.Auth auth) throws Exception {
        // 若磁盘上的 refresh 已比内存新（其他流程轮换过），先取最新
        AccountStore.Entry stored = store.get(platform, accountId);
        WorkBuddyProvider.Auth base = auth;
        if (stored != null) {
            WorkBuddyProvider.Auth diskAuth = WorkBuddyProvider.Auth.fromJson(stored.auth);
            diskAuth.provider = platform;
            if (!diskAuth.refresh.isEmpty() && auth.refresh != null && !diskAuth.refresh.equals(auth.refresh)) {
                base = diskAuth;
            } else if (diskAuth.access != null && !diskAuth.access.isEmpty()) {
                base = diskAuth;
            }
        }
        WorkBuddyProvider.Auth next = WorkBuddyProvider.refreshToken(base);
        JSONObject patch = new JSONObject();
        try { patch.put("auth", next.toJson()); } catch (Exception ignored) {}
        store.update(platform, accountId, patch);
        return next;
    }

    // ---------- QwenWork ----------

    private AccState loadQwAccount(AccountStore.Entry entry, boolean force) {
        String ckKey = entry.platform + ":" + entry.id;
        Long at = oauthCacheAt.get(ckKey);
        AccState cached = oauthCache.get(ckKey);
        if (!force && cached != null && at != null && System.currentTimeMillis() - at < 180_000) return cached;

        QwenWorkProvider.Auth auth = new QwenWorkProvider.Auth();
        auth.deviceToken = Json.optStr(entry.auth, "deviceToken");
        auth.access = Json.optStr(entry.auth, "access");
        QwenWorkProvider.Res r = QwenWorkProvider.fetchLots(auth);
        AccState data = new AccState();
        data.label = entry.label;
        if (r.lots != null) {
            for (QwenWorkProvider.Lot l : r.lots) {
                if (l.remain <= 0) continue;
                Item it = new Item();
                it.label = l.label.isEmpty() ? "积分批次" : l.label;
                it.remain = l.remain;
                it.expireMs = l.expireMs;
                it.unit = "credits";
                data.items.add(it);
            }
        }
        for (Item it : data.items) data.remainTotal += it.remain;
        data.remainTotal = Json.round2(data.remainTotal);
        String label = !entry.label.isEmpty() ? entry.label : r.userName;
        String plan = !entry.plan.isEmpty() ? entry.plan : r.plan;
        data.plan = plan;
        if ((!entry.label.isEmpty() || !r.userName.isEmpty()) && !label.equals(entry.label)) {
            JSONObject patch = new JSONObject();
            try { patch.put("label", label); if (!plan.isEmpty()) patch.put("plan", plan); } catch (Exception ignored) {}
            store.update(entry.platform, entry.id, patch);
        }
        data.quotaError = r.ok ? "" : (r.error.isEmpty() ? "QwenWork 查询失败" : r.error);
        if (r.authInvalid) {
            data.checkinState = "failed";
            data.checkinLabel = "登录失效";
            data.checkinText = "凭证已失效，请在「账号」页重新授权";
        } else {
            data.checkinState = "none";
            data.checkinLabel = "任务中心发放";
            data.checkinText = "积分通过官方任务中心活动自动发放";
        }
        oauthCache.put(ckKey, data);
        oauthCacheAt.put(ckKey, System.currentTimeMillis());
        return data;
    }

    // ---------- 豆包 ----------

    private AccState loadDbAccount(AccountStore.Entry entry, boolean force) {
        String ckKey = entry.platform + ":" + entry.id;
        Long at = oauthCacheAt.get(ckKey);
        AccState cached = oauthCache.get(ckKey);
        if (!force && cached != null && at != null && System.currentTimeMillis() - at < 180_000) return cached;

        DoubaoProvider.Session session = DoubaoProvider.Session.fromJson(entry.auth);
        DoubaoProvider.OverviewRes ov = DoubaoProvider.fetchOverview(session);
        DoubaoProvider.CheckinStatusRes st = DoubaoProvider.fetchCheckinStatus(session);
        AccState data = new AccState();
        data.label = entry.label;
        if (st.ok && st.active) {
            if (st.checked) {
                data.checkinState = "done";
                data.checkinLabel = "已签到";
                data.checkinText = "今日已签到，签到额度已到账";
                data.checkinCredit = st.credit;
            } else {
                data.checkinState = "pending";
                data.checkinLabel = "待签到";
                data.checkinText = String.format(Locale.US, "今日尚未签到（可领 %d 额度）", (long) st.credit);
                data.checkinCredit = st.credit;
            }
        } else if (st.ok && st.noTask) {
            data.checkinState = "inactive";
            data.checkinLabel = "无签到任务";
            data.checkinText = st.message.isEmpty() ? "当前账号无每日签到任务" : st.message;
        } else {
            data.checkinState = "unknown";
            data.checkinLabel = "状态待核对";
            data.checkinText = st.error.isEmpty() ? "登录状态异常，请重新授权" : st.error;
        }
        for (DoubaoProvider.Batch b : ov.batches) {
            if (b.remain <= 0) continue;
            Item it = new Item();
            it.label = b.label.isEmpty() ? "赠送额度" : b.label;
            it.remain = b.remain;
            it.expireMs = b.expireMs;
            it.unit = "额度";
            data.items.add(it);
        }
        double sum = 0;
        for (Item it : data.items) sum += it.remain;
        if (!data.items.isEmpty()) data.remainTotal = Json.round2(sum);
        else if (ov.ok) data.remainTotal = Json.round2(ov.totalRemain);
        data.plan = ov.plan;
        data.quotaError = ov.ok ? "" : (ov.error.isEmpty() ? "豆包额度查询失败" : ov.error);
        oauthCache.put(ckKey, data);
        oauthCacheAt.put(ckKey, System.currentTimeMillis());
        return data;
    }

    // ---------- 快照构建 ----------

    public JSONObject buildSnapshot(boolean force) {
        List<Group> groups = new ArrayList<>();
        groups.add(buildWbGroup("workbuddy", "WorkBuddy（国内版）", "WB", force));
        groups.add(buildWbGroup("workbuddy-ai", "WorkBuddy AI（国际版）", "WAI", force));
        groups.add(buildQwGroup(force));
        groups.add(buildDbGroup(force));
        groups.add(buildScnetGroup(force));
        groups.add(buildMassGroup(force));

        int totalCheckTargets = 0, totalChecked = 0;
        double totalCredits = 0;
        for (Group g : groups) {
            if ("scnet".equals(g.key)) {
                if (g.scnetState != null && g.scnetState.bound) {
                    totalCheckTargets++;
                    if ("done".equals(g.scnetClaimedState)) totalChecked++;
                }
            } else if ("mass".equals(g.key)) {
                // 无签到
            } else {
                for (AccState a : g.accounts) {
                    totalCheckTargets++;
                    if ("done".equals(a.checkinState)) {
                        totalChecked++;
                        totalCredits += a.checkinCredit;
                    }
                }
            }
        }

        JSONArray gArr = new JSONArray();
        for (Group g : groups) gArr.put(groupToJson(g));
        JSONObject summary = new JSONObject();
        try {
            summary.put("totalCheckTargets", totalCheckTargets);
            summary.put("totalChecked", totalChecked);
            summary.put("todayCredits", totalCredits);
        } catch (Exception ignored) {}
        JSONObject snap = new JSONObject();
        try {
            snap.put("generated", new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).format(new Date()));
            snap.put("version", "2.0.0-standalone");
            snap.put("mode", "standalone");
            snap.put("summary", summary);
            snap.put("groups", gArr);
            snap.put("checkinResults", new JSONArray());
        } catch (Exception ignored) {}
        return snap;
    }

    private JSONObject groupToJson(Group g) {
        JSONObject o = new JSONObject();
        try {
            o.put("key", g.key);
            o.put("provider", g.provider);
            o.put("title", g.title);
            o.put("icon", g.icon);
            o.put("kind", g.kind);
            o.put("checkinSupported", g.checkinSupported);
            o.put("checkinHint", g.checkinHint);
            o.put("error", g.error);
            JSONArray accs = new JSONArray();
            for (AccState a : g.accounts) {
                JSONObject ao = new JSONObject();
                ao.put("user", AccountStore.mask(a.label));
                ao.put("plan", a.plan);
                ao.put("remainTotal", a.remainTotal);
                ao.put("quotaError", a.quotaError);
                JSONObject ck = new JSONObject();
                ck.put("state", a.checkinState);
                ck.put("label", a.checkinLabel);
                ck.put("text", a.checkinText);
                ck.put("credit", a.checkinCredit);
                ao.put("checkin", ck);
                JSONArray items = new JSONArray();
                for (Item it : a.items) {
                    JSONObject io = new JSONObject();
                    io.put("label", it.label);
                    io.put("remain", it.remain);
                    io.put("expireMs", it.expireMs == null ? JSONObject.NULL : it.expireMs);
                    io.put("unit", it.unit);
                    if (!it.account.isEmpty()) io.put("account", it.account);
                    items.put(io);
                }
                ao.put("items", items);
                accs.put(ao);
            }
            o.put("accounts", accs);
            JSONArray exArr = new JSONArray();
            for (ExpirySummary es : g.expiry) {
                if (es.items.isEmpty()) continue;
                JSONObject eo = new JSONObject();
                eo.put("title", es.title);
                eo.put("unit", es.unit);
                eo.put("totalRemain", Json.round2(es.totalRemain));
                JSONArray eitems = new JSONArray();
                for (Item it : es.items) {
                    JSONObject io = new JSONObject();
                    io.put("label", it.label);
                    io.put("remain", it.remain);
                    io.put("expireMs", it.expireMs == null ? JSONObject.NULL : it.expireMs);
                    io.put("unit", it.unit);
                    if (!it.account.isEmpty()) io.put("account", it.account);
                    eitems.put(io);
                }
                if (es.nearest != null) {
                    JSONObject n = new JSONObject();
                    n.put("label", es.nearest.label);
                    n.put("remain", es.nearest.remain);
                    n.put("expireMs", es.nearest.expireMs == null ? JSONObject.NULL : es.nearest.expireMs);
                    if (!es.nearest.account.isEmpty()) n.put("account", es.nearest.account);
                    eo.put("nearest", n);
                }
                exArr.put(eo);
            }
            o.put("expiry", exArr);
            if (g.scnetState != null) {
                o.put("scnetState", scnetStateToJson(g.scnetState));
                JSONObject ck = new JSONObject();
                ck.put("supported", true);
                ck.put("state", g.scnetClaimedState);
                ck.put("label", g.scnetClaimedLabel);
                ck.put("text", g.scnetClaimedText);
                o.put("checkin", ck);
            }
            if ("mass".equals(g.key)) {
                JSONObject ms = new JSONObject();
                ms.put("bound", g.massBound);
                ms.put("expired", g.massExpired);
                ms.put("sessionError", g.massError);
                ms.put("totalRemaining", g.massTotalRemaining);
                if (g.massCredits != null) {
                    JSONArray plans = new JSONArray();
                    for (MassProvider.Plan p : g.massCredits.plans) {
                        JSONObject po = new JSONObject();
                        po.put("name", p.name);
                        po.put("active", p.active);
                        po.put("usable", p.usable);
                        po.put("totalAmount", p.totalAmount);
                        po.put("usedAmount", p.usedAmount);
                        po.put("remainAmount", p.remainAmount);
                        po.put("remainPct", p.remainPct);
                        po.put("unit", p.unit);
                        po.put("startTime", p.startTime);
                        po.put("endTime", p.endTime);
                        po.put("remainingDays", p.remainingDays == null ? JSONObject.NULL : p.remainingDays);
                        po.put("expireMs", p.expireMs > 0 ? p.expireMs : JSONObject.NULL);
                        plans.put(po);
                    }
                    ms.put("plans", plans);
                    ms.put("totalCredit", g.massCredits.totalCredit);
                    ms.put("monthlyConsumed", g.massCredits.monthlyConsumed);
                    ms.put("totalConsumed", g.massCredits.totalConsumed);
                }
                o.put("massState", ms);
                o.put("summaryCount", g.summaryCount);
                o.put("summaryChecked", 0);
            }
            o.put("summaryCount", g.summaryCount);
            o.put("summaryChecked", g.summaryChecked);
        } catch (Exception ignored) {}
        return o;
    }

    private JSONObject scnetStateToJson(ScnetProvider.Overview st) {
        JSONObject o = new JSONObject();
        try {
            o.put("bound", st.bound);
            o.put("expired", st.expired);
            o.put("error", st.error);
            JSONObject u = new JSONObject();
            u.put("userName", st.userName);
            u.put("mobile", st.userMobile);
            o.put("user", u);
            JSONArray acts = new JSONArray();
            for (ScnetProvider.Activity a : st.activities) {
                JSONObject ao = new JSONObject();
                ao.put("id", a.id);
                ao.put("name", a.name);
                ao.put("title", a.title);
                ao.put("hasResource", a.hasResource);
                ao.put("eligible", a.eligible);
                ao.put("claimed", a.claimed == null ? JSONObject.NULL : a.claimed);
                ao.put("dailyToken", a.dailyToken);
                acts.put(ao);
            }
            o.put("activities", acts);
            o.put("allClaimed", st.allClaimed);
            o.put("activitiesError", st.activitiesError);
            if (st.credits != null) {
                JSONObject cr = new JSONObject();
                cr.put("totalBalance", st.credits.totalBalance);
                cr.put("reportedTotalBalance", st.credits.reportedTotalBalance);
                cr.put("totalPurchaseCount", st.credits.totalPurchaseCount);
                cr.put("totalUsed", st.credits.totalUsed);
                JSONArray packs = new JSONArray();
                for (ScnetProvider.Pack p : st.credits.packs) {
                    JSONObject po = new JSONObject();
                    po.put("id", p.id);
                    po.put("model", p.model);
                    po.put("balance", p.balance);
                    po.put("total", p.total);
                    po.put("remainPct", p.remainPct);
                    po.put("expireTime", p.expireTime);
                    po.put("expireMs", p.expireMs > 0 ? p.expireMs : JSONObject.NULL);
                    packs.put(po);
                }
                cr.put("packs", packs);
                o.put("credits", cr);
            }
            o.put("creditsError", st.creditsError);
            if (!st.tokenPlans.isEmpty()) {
                JSONArray plans = new JSONArray();
                for (ScnetProvider.Plan p : st.tokenPlans) {
                    JSONObject po = new JSONObject();
                    po.put("name", p.name);
                    po.put("code", p.code);
                    po.put("totalAmount", p.totalAmount);
                    po.put("usedAmount", p.usedAmount);
                    po.put("remainAmount", p.remainAmount);
                    po.put("remainPct", p.remainPct);
                    po.put("unit", p.unit);
                    po.put("startTime", p.startTime);
                    po.put("endTime", p.endTime);
                    po.put("remainingDays", p.remainingDays == null ? JSONObject.NULL : p.remainingDays);
                    po.put("expireMs", p.expireMs > 0 ? p.expireMs : JSONObject.NULL);
                    plans.put(po);
                }
                o.put("tokenPlans", plans);
            }
            o.put("tokenPlansError", st.tokenPlansError);
        } catch (Exception ignored) {}
        return o;
    }

    private Group buildWbGroup(String provider, String title, String icon, boolean force) {
        Group g = new Group();
        g.key = provider;
        g.provider = provider;
        g.title = title;
        g.icon = icon;
        g.checkinHint = "每日签到领积分，签到与额度均走官方接口，手机独立执行。";
        List<AccountStore.Entry> entries = store.list(provider);
        List<Item> allItems = new ArrayList<>();
        for (AccountStore.Entry entry : entries) {
            try {
                AccState st = loadWbAccount(entry, "workbuddy-ai".equals(provider) ? "intl" : "cn", force);
                g.accounts.add(st);
                for (Item it : st.items) allItems.add(it);
                if (!st.quotaError.isEmpty() && g.error.isEmpty()) g.error = st.quotaError;
            } catch (Exception e) {
                if (g.error.isEmpty()) g.error = String.valueOf(e.getMessage());
            }
        }
        ExpirySummary es = buildExpirySummary(allItems, title, "credits");
        if (!es.items.isEmpty()) g.expiry.add(es);
        g.summaryCount = g.accounts.size();
        for (AccState a : g.accounts) if ("done".equals(a.checkinState)) g.summaryChecked++;
        return g;
    }

    private Group buildQwGroup(boolean force) {
        Group g = new Group();
        g.key = "qwenwork";
        g.provider = "qwenwork";
        g.title = "QwenWork（千问办公）";
        g.icon = "QW";
        g.checkinSupported = false;
        g.checkinHint = "官方积分通过「任务中心」任务自动发放，无需每日手动签到。";
        List<AccountStore.Entry> entries = store.list("qwenwork");
        List<Item> allItems = new ArrayList<>();
        for (AccountStore.Entry entry : entries) {
            try {
                AccState st = loadQwAccount(entry, force);
                g.accounts.add(st);
                for (Item it : st.items) allItems.add(it);
                if (!st.quotaError.isEmpty() && g.error.isEmpty()) g.error = st.quotaError;
            } catch (Exception e) {
                if (g.error.isEmpty()) g.error = String.valueOf(e.getMessage());
            }
        }
        ExpirySummary es = buildExpirySummary(allItems, g.title, "credits");
        if (!es.items.isEmpty()) g.expiry.add(es);
        g.summaryCount = g.accounts.size();
        return g;
    }

    private Group buildDbGroup(boolean force) {
        Group g = new Group();
        g.key = "doubao-work";
        g.provider = "doubao-work";
        g.title = "豆包工作 Doubao Work";
        g.icon = "豆";
        g.checkinSupported = true;
        g.checkinHint = "独立版仅展示签到状态并在到点提醒；签到需在豆包客户端内完成。";
        List<AccountStore.Entry> entries = store.list("doubao-work");
        List<Item> allItems = new ArrayList<>();
        for (AccountStore.Entry entry : entries) {
            try {
                AccState st = loadDbAccount(entry, force);
                g.accounts.add(st);
                for (Item it : st.items) allItems.add(it);
                if (!st.quotaError.isEmpty() && g.error.isEmpty()) g.error = st.quotaError;
            } catch (Exception e) {
                if (g.error.isEmpty()) g.error = String.valueOf(e.getMessage());
            }
        }
        ExpirySummary es = buildExpirySummary(allItems, g.title, "额度");
        if (!es.items.isEmpty()) g.expiry.add(es);
        g.summaryCount = g.accounts.size();
        for (AccState a : g.accounts) if ("done".equals(a.checkinState)) g.summaryChecked++;
        return g;
    }

    private Group buildScnetGroup(boolean force) {
        Group g = new Group();
        g.key = "scnet";
        g.provider = "scnet";
        g.title = "国家超算 SCNet";
        g.icon = "超";
        g.kind = "api-key-group";
        g.checkinHint = "每日签到领 3000 万免费 Tokens（7 天有效），手机独立领取。";
        ScnetProvider.Session session = store.getScnet();
        if (session == null || !session.valid()) {
            g.scnetState = new ScnetProvider.Overview();
            g.scnetState.bound = false;
            g.scnetClaimedState = "unbound";
            g.scnetClaimedLabel = "未登录";
            g.scnetClaimedText = "在「账号」页粘贴 Cookie 或 Token 登录";
        } else {
            ScnetProvider.Overview st = new ScnetProvider.Overview();
            st.bound = true;
            st.checkedAt = System.currentTimeMillis();
            // 会话校验（10 分钟内不重复）
            ScnetProvider.Res rs = ScnetProvider.resolveSession(session);
            if (!rs.ok) {
                st.expired = rs.expired;
                st.error = rs.error;
                g.scnetState = st;
                g.scnetClaimedState = rs.expired ? "failed" : "failed";
                g.scnetClaimedLabel = rs.expired ? "会话已过期" : "会话异常";
                g.scnetClaimedText = rs.error;
            } else {
                session.token = rs.session.token;
                session.jsessionid = rs.session.jsessionid;
                session.userName = rs.userName;
                session.mobile = rs.userMobile;
                store.saveScnet(session);
                st.userName = rs.userName;
                st.userMobile = rs.userMobile;
                ScnetProvider.Res acts = ScnetProvider.fetchActivities(session);
                if (acts.ok) {
                    st.activities = acts.activities;
                    boolean all = !acts.activities.isEmpty();
                    for (ScnetProvider.Activity a : acts.activities) if (!Boolean.TRUE.equals(a.claimed)) all = false;
                    st.allClaimed = all;
                    int daily = 0;
                    for (ScnetProvider.Activity a : acts.activities) if (a.dailyToken) daily++;
                    st.dailyCount = daily;
                } else {
                    st.activitiesError = acts.error;
                }
                ScnetProvider.Res creds = ScnetProvider.fetchScnetCredits(session);
                if (creds.ok) st.credits = creds.credits;
                else st.creditsError = creds.error;
                ScnetProvider.Res tps = ScnetProvider.fetchScnetTokenPlans(session);
                if (tps.ok) st.tokenPlans = tps.plans;
                else st.tokenPlansError = tps.error;
                g.scnetState = st;
                // claimed 状态判定（对应 board.mjs）
                if (st.activities != null && !st.activities.isEmpty()) {
                    int unknownCount = 0, unclaimedCount = 0;
                    for (ScnetProvider.Activity a : st.activities) {
                        if (a.claimed == null) unknownCount++;
                        else if (!a.claimed) unclaimedCount++;
                    }
                    if (st.allClaimed) {
                        g.scnetClaimedState = "done";
                        g.scnetClaimedLabel = "已领取";
                        g.scnetClaimedText = "今日 " + st.activities.size() + " 项免费 Token 活动均已领取";
                    } else if (unknownCount > 0) {
                        g.scnetClaimedState = "unknown";
                        g.scnetClaimedLabel = "状态待确认";
                        g.scnetClaimedText = "有 " + unknownCount + " 项活动领取状态暂未确认，将自动重试核对";
                    } else {
                        g.scnetClaimedState = "pending";
                        g.scnetClaimedLabel = "待领取";
                        g.scnetClaimedText = "有 " + unclaimedCount + " 项免费活动待领取";
                    }
                } else {
                    g.scnetClaimedState = "unknown";
                    g.scnetClaimedLabel = st.activitiesError.isEmpty() ? "无活动" : "查询失败";
                    g.scnetClaimedText = st.activitiesError.isEmpty() ? "当前暂无进行中的每日活动" : st.activitiesError;
                }
            }
        }
        // 到期汇总：Token Plan + 免费量包
        if (g.scnetState != null && g.scnetState.tokenPlans != null && !g.scnetState.tokenPlans.isEmpty()) {
            List<Item> items = new ArrayList<>();
            for (ScnetProvider.Plan p : g.scnetState.tokenPlans) {
                if (p.remainAmount <= 0) continue;
                Item it = new Item();
                it.label = p.name;
                it.remain = p.remainAmount;
                it.expireMs = p.expireMs;
                it.unit = "Credits";
                items.add(it);
            }
            ExpirySummary es = buildExpirySummary(items, "Token Plan 套餐（Credits）", "Credits");
            if (!es.items.isEmpty()) g.expiry.add(es);
        }
        if (g.scnetState != null && g.scnetState.credits != null) {
            List<Item> items = new ArrayList<>();
            for (ScnetProvider.Pack p : g.scnetState.credits.packs) {
                if (p.balance <= 0) continue;
                Item it = new Item();
                it.label = p.model;
                it.remain = p.balance;
                it.expireMs = p.expireMs;
                it.unit = "Tokens";
                items.add(it);
            }
            ExpirySummary es = buildExpirySummary(items, "免费量包（Tokens）", "Tokens");
            if (!es.items.isEmpty()) g.expiry.add(es);
        }
        g.summaryCount = g.scnetState != null && g.scnetState.bound ? 1 : 0;
        g.summaryChecked = "done".equals(g.scnetClaimedState) ? 1 : 0;
        return g;
    }

    private Group buildMassGroup(boolean force) {
        Group g = new Group();
        g.key = "mass";
        g.provider = "mass";
        g.title = "蚂蚁 Mass（DTMaaS）";
        g.icon = "蚂";
        g.kind = "api-key-group";
        g.checkinSupported = false;
        g.checkinHint = "Token Plan 套餐按「先买先扣」顺序展示官方实时到期数据；平台无每日签到活动。";
        MassProvider.Session session = store.getMass();
        g.massBound = session != null && !session.cookie.isEmpty();
        if (!g.massBound) {
            g.massTotalRemaining = 0;
        } else {
            MassProvider.Res r = MassProvider.fetchPlans(session);
            if (r.ok) {
                session.cookie = r.cookie.isEmpty() ? session.cookie : r.cookie;
                session.tenantId = r.tenantId;
                store.saveMass(session);
                g.massCredits = r.credits;
                g.massTotalRemaining = r.credits.totalRemaining;
            } else {
                g.massError = r.error;
                g.massExpired = r.expired;
            }
        }
        // 到期汇总
        if (g.massCredits != null) {
            List<Item> items = new ArrayList<>();
            long now = System.currentTimeMillis();
            for (MassProvider.Plan p : g.massCredits.plans) {
                if (!p.active || p.remainAmount <= 0) continue;
                if (p.expireMs > 0 && p.expireMs <= now) continue;
                Item it = new Item();
                it.label = p.name;
                it.remain = p.remainAmount;
                it.expireMs = p.expireMs;
                it.unit = "Credits";
                items.add(it);
            }
            ExpirySummary es = buildExpirySummary(items, "Token Plan 套餐（Credits）", "Credits");
            if (!es.items.isEmpty()) g.expiry.add(es);
        }
        g.summaryCount = g.massBound ? 1 : 0;
        return g;
    }

    // ---------- 签到执行 ----------

    public static final class CheckinOutcome {
        public boolean ok;
        public String provider = "";
        public String outcome = "";
        public double credit;
        public String message = "";
    }

    /** 手动/定时签到：WorkBuddy 双版本（401 续期重试）+ SCNet。 */
    public List<CheckinOutcome> runCheckin(String target) {
        List<CheckinOutcome> results = new ArrayList<>();
        if ("workbuddy".equals(target) || "all".equals(target) || "oauth".equals(target)) {
            for (AccountStore.Entry entry : store.list("workbuddy")) {
                results.add(runWbCheckinWithRefresh("workbuddy", entry));
            }
        }
        if ("workbuddy-ai".equals(target) || "all".equals(target) || "oauth".equals(target)) {
            for (AccountStore.Entry entry : store.list("workbuddy-ai")) {
                results.add(runWbCheckinWithRefresh("workbuddy-ai", entry));
            }
        }
        if ("scnet".equals(target) || "all".equals(target)) {
            ScnetProvider.Session session = store.getScnet();
            if (session != null && session.valid()) {
                ScnetProvider.Res r = ScnetProvider.scnetCheckin(session);
                store.saveScnet(session);
                CheckinOutcome o = new CheckinOutcome();
                o.provider = "scnet";
                o.ok = r.ok;
                o.outcome = r.outcome;
                o.message = r.error;
                results.add(o);
                oauthCache.clear();
                oauthCacheAt.clear();
            } else if ("scnet".equals(target)) {
                CheckinOutcome o = new CheckinOutcome();
                o.provider = "scnet";
                o.outcome = "unbound";
                o.message = "尚未登录 SCNet 平台会话";
                results.add(o);
            }
        }
        return results;
    }

    /** 单账号 WorkBuddy 签到（对应 runWbCheckinWithAuthRefresh）。 */
    public CheckinOutcome runWbCheckinWithRefresh(String provider, AccountStore.Entry entry) {
        WorkBuddyProvider.Auth auth = WorkBuddyProvider.Auth.fromJson(entry.auth);
        auth.provider = provider;
        WorkBuddyProvider.CheckinResult r = WorkBuddyProvider.runDailyCheckin(auth);
        if (!r.ok && r.authFailed && !auth.refresh.isEmpty()) {
            try {
                auth = rotateToken(provider, entry.id, auth);
                r = WorkBuddyProvider.runDailyCheckin(auth);
            } catch (Exception e) {
                r = new WorkBuddyProvider.CheckinResult();
                r.outcome = "failed";
                r.message = "Token 续期失败：" + e.getMessage();
            }
        }
        CheckinOutcome o = new CheckinOutcome();
        o.provider = provider;
        o.ok = r.ok;
        o.outcome = r.outcome;
        o.credit = r.credit;
        o.message = r.message;
        if (r.ok) {
            oauthCache.remove(provider + ":" + entry.id);
            oauthCacheAt.remove(provider + ":" + entry.id);
        }
        return o;
    }

    public void clearCache() {
        oauthCache.clear();
        oauthCacheAt.clear();
    }
}

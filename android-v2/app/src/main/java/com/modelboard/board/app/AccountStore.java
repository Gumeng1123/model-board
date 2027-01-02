package com.modelboard.board.app;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.Date;
import java.util.List;
import java.util.Locale;

/**
 * 自有凭证仓库：全部账号凭证明文仅存在于内存，落盘整体经 AndroidKeyStore AES-GCM 加密。
 * 结构对应 PC 端 auth-store.mjs v2：accounts { workbuddy[], workbuddy-ai[], qwenwork[], doubao-work[] }
 * 加 scnet（Session JSON）与 mass（Session JSON）两个单会话渠道。
 */
public final class AccountStore {
    public static final class Entry {
        public String id = "";
        public String platform = "";
        public String key = "";
        public String uid = "";
        public String label = "";
        public String plan = "";
        public long createdAt;
        public long updatedAt;
        public JSONObject auth = new JSONObject(); // provider 原始凭证（WorkBuddy auth / qwenwork auth / doubao session）

        public JSONObject toJson() {
            JSONObject o = new JSONObject();
            try {
                o.put("id", id);
                o.put("platform", platform);
                o.put("key", key);
                o.put("uid", uid);
                o.put("label", label);
                o.put("plan", plan);
                o.put("createdAt", createdAt);
                o.put("updatedAt", updatedAt);
                o.put("auth", auth);
            } catch (Exception ignored) {}
            return o;
        }

        public static Entry fromJson(JSONObject o) {
            Entry e = new Entry();
            if (o == null) return e;
            e.id = Json.optStr(o, "id");
            e.platform = Json.optStr(o, "platform");
            e.key = Json.optStr(o, "key");
            e.uid = Json.optStr(o, "uid");
            e.label = Json.optStr(o, "label");
            e.plan = Json.optStr(o, "plan");
            e.createdAt = o.optLong("createdAt", 0L);
            e.updatedAt = o.optLong("updatedAt", 0L);
            JSONObject a = Json.obj(o.opt("auth"));
            if (a != null) e.auth = a;
            return e;
        }
    }

    public interface Listener { void onAccountsChanged(); }

    private static final String KEY_DATA = "accounts_v2";
    private static final String KEY_SCNET = "scnet_session";
    private static final String KEY_MASS = "mass_session";

    private final SecureStore store;
    private volatile JSONObject data;     // { accounts: {...} }
    private volatile ScnetProvider.Session scnet;
    private volatile MassProvider.Session mass;
    private volatile Listener listener;

    public AccountStore(SecureStore store) {
        this.store = store;
        load();
    }

    public void setListener(Listener l) {
        listener = l;
    }

    private void notifyChanged() {
        Listener l = listener;
        if (l != null) l.onAccountsChanged();
    }

    private void load() {
        JSONObject parsed = null;
        String raw = store.get(KEY_DATA);
        if (raw != null) {
            try { parsed = new JSONObject(raw); } catch (Exception ignored) {}
        }
        if (parsed == null || Json.obj(parsed.opt("accounts")) == null) {
            parsed = new JSONObject();
            try { parsed.put("accounts", new JSONObject()); } catch (Exception ignored) {}
        }
        data = parsed;
        String sc = store.get(KEY_SCNET);
        if (sc != null) {
            try { scnet = ScnetProvider.Session.fromJson(new JSONObject(sc)); } catch (Exception ignored) {}
        }
        String ms = store.get(KEY_MASS);
        if (ms != null) {
            try {
                JSONObject m = new JSONObject(ms);
                MassProvider.Session s = new MassProvider.Session();
                s.cookie = Json.optStr(m, "cookie");
                s.tenantId = Json.optStr(m, "tenantId");
                s.loginName = Json.optStr(m, "loginName");
                if (!s.cookie.isEmpty()) mass = s;
            } catch (Exception ignored) {}
        }
    }

    private synchronized void persist() {
        JSONObject snapshot = data;
        store.put(KEY_DATA, snapshot.toString());
    }

    // ---------- 四平台账号 ----------

    private static final String[] PLATFORMS = {"workbuddy", "workbuddy-ai", "qwenwork", "doubao-work"};

    public List<Entry> list(String platform) {
        List<Entry> out = new ArrayList<>();
        JSONObject accounts = Json.obj(data.opt("accounts"));
        if (accounts == null) return out;
        // 页面「账号」列表按 all 拉取全平台；不特判会直接返回空数组（只显示 SCNet/Mass 两个单会话）
        if (platform == null || platform.isEmpty() || "all".equals(platform)) {
            for (String p : PLATFORMS) out.addAll(collect(accounts, p));
            return out;
        }
        return collect(accounts, platform);
    }

    private List<Entry> collect(JSONObject accounts, String platform) {
        List<Entry> out = new ArrayList<>();
        JSONArray arr = accounts.optJSONArray(platform);
        if (arr == null) return out;
        for (int i = 0; i < arr.length(); i++) {
            Entry e = Entry.fromJson(Json.obj(arr.opt(i)));
            if (e != null) {
                if (e.platform.isEmpty()) e.platform = platform;
                out.add(e);
            }
        }
        return out;
    }

    public Entry get(String platform, String id) {
        for (Entry e : list(platform)) if (e.id.equals(id)) return e;
        return null;
    }

    /**
     * 保存或更新账号（按 key 去重；同一账号重新登录只更新凭证）。
     * 失败时抛异常，由调用方转成「导入/绑定失败」提示——绝不静默吞掉（旧实现返回原 entry，
     * 导致页面显示成功、实际一条都没写盘）。
     */
    public synchronized Entry upsert(String platform, Entry entry, String keyField) {
        try {
            String field = keyField == null ? "" : keyField;
            JSONObject accounts = Json.obj(data.opt("accounts"));
            if (accounts == null) {
                accounts = new JSONObject();
                data.put("accounts", accounts);
            }
            JSONArray arr = accounts.optJSONArray(platform);
            if (arr == null) arr = new JSONArray();
            String keyVal = !field.isEmpty() ? Json.optStr(entry.toJson(), field) : entry.id;
            if (keyVal == null || keyVal.isEmpty()) keyVal = entry.id;
            int idx = -1;
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = Json.obj(arr.opt(i));
                if (o == null) continue;
                String k = field.isEmpty() ? "" : Json.optStr(o, field);
                if (k.isEmpty()) k = Json.optStr(o, "id");
                if (keyVal.equals(k)) { idx = i; break; }
            }
            Entry merged = new Entry();
            merged.id = idx >= 0 ? Json.optStr(Json.obj(arr.opt(idx)), "id") : newId();
            merged.platform = platform;
            merged.key = entry.key;
            merged.uid = entry.uid;
            merged.label = entry.label;
            merged.plan = entry.plan;
            merged.createdAt = idx >= 0 ? Json.obj(arr.opt(idx)).optLong("createdAt", System.currentTimeMillis()) : System.currentTimeMillis();
            merged.updatedAt = System.currentTimeMillis();
            merged.auth = entry.auth;
            if (idx >= 0) arr.put(idx, merged.toJson());
            else {
                arr.put(merged.toJson());
                accounts.put(platform, arr);
            }
            persist();
            notifyChanged();
            return merged;
        } catch (Exception e) {
            throw new IllegalStateException("保存账号失败：" + e.getMessage(), e);
        }
    }

    /** 更新账号字段（凭证轮换等）。 */
    public synchronized void update(String platform, String id, JSONObject patch) {
        try {
            JSONObject accounts = Json.obj(data.opt("accounts"));
            if (accounts == null) return;
            JSONArray arr = accounts.optJSONArray(platform);
            if (arr == null) return;
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = Json.obj(arr.opt(i));
                if (o == null || !id.equals(Json.optStr(o, "id"))) continue;
                java.util.Iterator<String> keys = patch.keys();
                while (keys.hasNext()) {
                    String k = keys.next();
                    o.put(k, patch.opt(k));
                }
                o.put("updatedAt", System.currentTimeMillis());
                arr.put(i, o);
                persist();
                notifyChanged();
                return;
            }
        } catch (Exception ignored) {}
    }

    public synchronized void remove(String platform, String id) {
        try {
            JSONObject accounts = Json.obj(data.opt("accounts"));
            if (accounts == null) return;
            JSONArray arr = accounts.optJSONArray(platform);
            if (arr == null) return;
            JSONArray next = new JSONArray();
            boolean changed = false;
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = Json.obj(arr.opt(i));
                if (o != null && id.equals(Json.optStr(o, "id"))) { changed = true; continue; }
                if (o != null) next.put(o);
            }
            if (changed) {
                accounts.put(platform, next);
                persist();
                notifyChanged();
            }
        } catch (Exception ignored) {}
    }

    public static String newId() {
        // 必须保证长度足够：旧实现用 randomToken(4)（4 字节 base64url 无填充仅 6 个字符）
        // 再 substring(0, 8)，必然抛 StringIndexOutOfBoundsException；而 upsert 又把异常吞掉，
        // 结果四平台账号「导入/登录成功」却从未落盘（只有走独立字段的 SCNet/Mass 显示出来）。
        byte[] b = new byte[6];
        new java.security.SecureRandom().nextBytes(b);
        StringBuilder sb = new StringBuilder(12);
        for (byte x : b) sb.append(String.format(Locale.US, "%02x", x & 0xff));
        return "acc_" + sb;
    }

    // ---------- SCNet 会话 ----------

    public ScnetProvider.Session getScnet() {
        return scnet;
    }

    public synchronized void saveScnet(ScnetProvider.Session s) {
        scnet = s;
        if (s == null || !s.valid()) store.remove(KEY_SCNET);
        else store.put(KEY_SCNET, s.toJson().toString());
        notifyChanged();
    }

    public boolean scnetBound() {
        ScnetProvider.Session s = scnet;
        return s != null && s.valid();
    }

    // ---------- Mass 会话 ----------

    public MassProvider.Session getMass() {
        return mass;
    }

    public synchronized void saveMass(MassProvider.Session s) {
        mass = s;
        if (s == null || s.cookie == null || s.cookie.isEmpty()) store.remove(KEY_MASS);
        else {
            JSONObject o = new JSONObject();
            try {
                o.put("cookie", s.cookie);
                o.put("tenantId", s.tenantId);
                o.put("loginName", s.loginName);
            } catch (Exception ignored) {}
            store.put(KEY_MASS, o.toString());
        }
        notifyChanged();
    }

    public boolean massBound() {
        MassProvider.Session s = mass;
        return s != null && s.cookie != null && !s.cookie.isEmpty();
    }

    // ---------- 工具 ----------

    public static String todayKey() {
        return new SimpleDateFormat("yyyy-MM-dd", Locale.US).format(new Date());
    }

    public static String todayKey(long ms) {
        return new SimpleDateFormat("yyyy-MM-dd", Locale.US).format(new Date(ms));
    }

    /** maskSensitiveText 简化版：邮箱/长手机号打码。 */
    public static String mask(String raw) {
        if (raw == null) return "";
        String s = raw.trim();
        if (s.contains("@")) {
            int at = s.indexOf('@');
            if (at > 2) return s.charAt(0) + "***" + s.substring(at);
        }
        if (s.length() > 24) return s.substring(0, 22) + "…";
        return s;
    }
}

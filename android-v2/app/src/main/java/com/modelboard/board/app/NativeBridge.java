package com.modelboard.board.app;

import android.webkit.JavascriptInterface;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.List;

/**
 * JS 原生桥（addJavascriptInterface，@JavascriptInterface）。
 * 每个方法同步执行网络会阻塞 UI 线程——页面侧一律通过异步方式调用；
 * 这里对耗时操作（登录/签到/刷新）内部起线程并以回调 JSON 返回。
 */
public final class NativeBridge {
    private final MainActivity activity;
    private final AccountStore store;
    private final Engine engine;
    private final Scheduler scheduler;

    public NativeBridge(MainActivity activity, AccountStore store, Engine engine, Scheduler scheduler) {
        this.activity = activity;
        this.store = store;
        this.engine = engine;
        this.scheduler = scheduler;
    }

    /** 通过 WebView 回传 JSON 结果（主线程）。 */
    private void reply(String cbId, JSONObject o) {
        if (cbId == null || cbId.isEmpty()) return;
        final String payload = o == null ? "{}" : o.toString();
        final String js = "window.__bridgeReply && window.__bridgeReply("
                + JSONObject.quote(cbId) + "," + payload + ");";
        activity.runOnUiThread(() -> activity.evalJs(js));
    }

    private JSONObject ok(Object data) {
        JSONObject o = new JSONObject();
        try { o.put("ok", true); if (data != null) o.put("data", data); } catch (Exception ignored) {}
        return o;
    }

    private JSONObject fail(String msg) {
        JSONObject o = new JSONObject();
        try { o.put("ok", false); o.put("error", msg == null ? "" : msg); } catch (Exception ignored) {}
        return o;
    }

    // ---------- 快照 ----------

    @JavascriptInterface
    public void getSnapshot(String cbId) {
        JSONObject snap = engine.lastSnapshot();
        reply(cbId, snap != null ? snap : fail("尚未初始化"));
    }

    @JavascriptInterface
    public void refresh(String forceStr, String cbId) {
        final boolean force = "1".equals(forceStr) || "true".equals(forceStr);
        new Thread(() -> {
            try {
                JSONObject snap = engine.buildSnapshot(force);
                engine.publishSnapshot(snap);
                JSONObject out = ok(snap);
                out.put("snapshot", snap);
                reply(cbId, out);
            } catch (Exception e) {
                reply(cbId, fail(String.valueOf(e.getMessage())));
            }
        }, "mb-refresh").start();
    }

    // ---------- 账号管理 ----------

    @JavascriptInterface
    public void listAccounts(String platform, String cbId) {
        try {
            JSONArray arr = new JSONArray();
            for (AccountStore.Entry e : store.list(platform)) {
                JSONObject o = e.toJson();
                o.remove("auth"); // 凭证不下发页面
                JSONObject authView = new JSONObject();
                String access = Json.optStr(e.auth, "access");
                String refresh = Json.optStr(e.auth, "refresh");
                String token = Json.optStr(e.auth, "deviceToken");
                String cookie = Json.optStr(e.auth, "cookieHeader");
                try {
                    authView.put("accessTail", access.length() > 6 ? access.substring(access.length() - 6) : access);
                    authView.put("hasRefresh", !refresh.isEmpty());
                    authView.put("tokenTail", token.length() > 6 ? token.substring(token.length() - 6) : token);
                    authView.put("cookieTail", cookie.length() > 6 ? cookie.substring(cookie.length() - 6) : cookie);
                    authView.put("expires", e.auth.optLong("expires", 0L));
                } catch (Exception ignored) {}
                o.put("authView", authView);
                arr.put(o);
            }
            JSONObject scnet = store.getScnet() == null ? new JSONObject() : store.getScnet().toJson();
            JSONObject mass = new JSONObject();
            MassProvider.Session ms = store.getMass();
            try {
                mass.put("bound", ms != null && !ms.cookie.isEmpty());
                mass.put("tenantId", ms == null ? "" : ms.tenantId);
                mass.put("loginName", ms == null ? "" : ms.loginName);
                if (ms != null && ms.cookie.length() > 6) {
                    mass.put("cookieTail", ms.cookie.substring(ms.cookie.length() - 6));
                }
            } catch (Exception ignored) {}
            JSONObject out = ok(arr);
            out.put("scnet", scnet);
            out.put("mass", mass);
            out.put("accounts", arr);
            reply(cbId, out);
        } catch (Exception e) {
            reply(cbId, fail(String.valueOf(e.getMessage())));
        }
    }

    /** 移除账号。 */
    @JavascriptInterface
    public void removeAccount(String platform, String id, String cbId) {
        try {
            store.remove(platform, id);
            if ("scnet".equals(platform)) store.saveScnet(null);
            if ("mass".equals(platform)) store.saveMass(null);
            engine.clearCache();
            reply(cbId, ok(true));
        } catch (Exception e) {
            reply(cbId, fail(String.valueOf(e.getMessage())));
        }
    }

    /** 通用登录入口：platform + payload（异步执行，验证通过才保存）。 */
    @JavascriptInterface
    public void login(String platform, String payloadJson, String cbId) {
        new Thread(() -> {
            JSONObject out;
            try {
                JSONObject payload = payloadJson == null || payloadJson.isEmpty() ? new JSONObject() : new JSONObject(payloadJson);
                out = handleLogin(platform, payload);
            } catch (Exception e) {
                out = fail("登录失败：" + e.getMessage());
            }
            reply(cbId, out);
        }, "mb-login").start();
    }

    private JSONObject handleLogin(String platform, JSONObject payload) throws Exception {
        if ("workbuddy".equals(platform) || "workbuddy-ai".equals(platform)) {
            String access = payload.getString("access").trim();
            if (access.isEmpty()) return fail("请粘贴 Access Token");
            String refresh = Json.optStr(payload, "refresh");
            String uid = Json.optStr(payload, "uid");
            if (uid.isEmpty()) {
                // JWT payload.sub
                try {
                    String[] parts = access.split("\\.");
                    if (parts.length >= 2) {
                        byte[] json = android.util.Base64.decode(parts[1], android.util.Base64.URL_SAFE | android.util.Base64.NO_WRAP);
                        JSONObject jwt = new JSONObject(new String(json, java.nio.charset.StandardCharsets.UTF_8));
                        uid = Json.optStr(jwt, "sub");
                    }
                } catch (Exception ignored) {}
            }
            if (uid.isEmpty()) return fail("无法从 Token 识别账号 UID，请同时填写 UID");
            String domain = Json.optStr(payload, "domain");
            JSONObject auth = new JSONObject();
            auth.put("provider", platform);
            auth.put("access", access);
            auth.put("refresh", refresh);
            auth.put("expires", System.currentTimeMillis() + 7L * 86400000L);
            auth.put("domain", domain);
            auth.put("uid", uid);
            auth.put("enterpriseId", Json.optStr(payload, "enterpriseId"));
            // 官方接口实测
            WorkBuddyProvider.Auth a = WorkBuddyProvider.Auth.fromJson(auth);
            a.provider = platform;
            WorkBuddyProvider.MeterRes pkg = WorkBuddyProvider.fetchPackages(a, "workbuddy-ai".equals(platform) ? "intl" : "cn");
            String label = decodeJwtName(access);
            if (!pkg.ok) {
                WorkBuddyProvider.CheckinStatus st = WorkBuddyProvider.fetchCheckinStatus(a);
                if (!st.ok) return fail("凭证验证未通过：" + (pkg.error.isEmpty() ? st.error : pkg.error));
            }
            AccountStore.Entry entry = new AccountStore.Entry();
            entry.key = platform + ":" + uid;
            entry.uid = uid;
            entry.label = label.isEmpty() ? "账号 ·" + uid.substring(Math.max(0, uid.length() - 4)) : label;
            entry.auth = auth;
            AccountStore.Entry saved = store.upsert(platform, entry, "key");
            JSONObject d = ok(true);
            d.put("accountLabel", saved.label);
            return d;
        }
        if ("qwenwork".equals(platform)) {
            String token = payload.getString("deviceToken").trim();
            if (token.isEmpty()) {
                token = payload.getString("token").trim();
            }
            if (token.isEmpty()) return fail("请粘贴 QwenWork Token");
            QwenWorkProvider.Auth auth = new QwenWorkProvider.Auth();
            auth.deviceToken = token;
            auth.access = token;
            QwenWorkProvider.Res check = QwenWorkProvider.fetchLots(auth);
            if (!check.ok) return fail("凭证验证未通过：" + check.error);
            String label = check.userName.isEmpty() ? "千问账号 ·" + token.substring(Math.max(0, token.length() - 4)) : check.userName;
            JSONObject authObj = new JSONObject();
            authObj.put("deviceToken", token);
            authObj.put("access", token);
            authObj.put("refresh", Json.optStr(payload, "refresh"));
            AccountStore.Entry entry = new AccountStore.Entry();
            entry.key = check.userId.isEmpty() ? "qwen:" + label : "qwen:uid:" + check.userId;
            entry.uid = check.userId;
            entry.label = label;
            entry.plan = check.plan;
            entry.auth = authObj;
            AccountStore.Entry saved = store.upsert("qwenwork", entry, "key");
            JSONObject d = ok(true);
            d.put("accountLabel", saved.label);
            return d;
        }
        if ("doubao-work".equals(platform)) {
            String cookie = payload.getString("cookie").trim();
            if (cookie.length() < 20 || !cookie.matches("(?i).*(sessionid|sid_guard|sid_tt).*")) {
                return fail("请粘贴包含 sessionid 的完整豆包 Cookie");
            }
            DoubaoProvider.Session session = new DoubaoProvider.Session();
            session.cookieHeader = cookie;
            DoubaoProvider.OverviewRes check = DoubaoProvider.fetchOverview(session);
            if (!check.ok) return fail("Cookie 验证未通过：" + check.error);
            String[] who = DoubaoProvider.fetchIdentity(session);
            JSONObject authObj = session.toJson();
            String label = who[1].isEmpty() ? "豆包工作账号" : who[1];
            String uid = who[0];
            AccountStore.Entry entry = new AccountStore.Entry();
            entry.key = uid.isEmpty() ? "doubao:cookie:" + Integer.toHexString(cookie.hashCode()) : "doubao:uid:" + uid;
            entry.uid = uid;
            entry.label = label;
            entry.auth = authObj;
            AccountStore.Entry saved = store.upsert("doubao-work", entry, "key");
            JSONObject d = ok(true);
            d.put("accountLabel", saved.label);
            return d;
        }
        if ("scnet".equals(platform)) {
            // Cookie / Token 两种输入
            String raw = payload.getString("cookie").trim();
            ScnetProvider.Session session = new ScnetProvider.Session();
            if (raw.startsWith("{")) {
                JSONObject j = new JSONObject(raw);
                session.token = Json.optStr(j, "Token", "token");
                session.jsessionid = Json.optStr(j, "jsessionid", "JSESSIONID");
            } else if (raw.contains("=")) {
                for (String part : raw.split(";")) {
                    int eq = part.indexOf('=');
                    if (eq <= 0) continue;
                    String k = part.substring(0, eq).trim().toLowerCase();
                    String v = part.substring(eq + 1).trim();
                    if ("token".equals(k)) session.token = v;
                    if ("jsessionid".equals(k)) session.jsessionid = v;
                }
            } else {
                session.token = raw; // 单值视为 Token
            }
            if (session.token.isEmpty()) return fail("未识别到有效 Token 或 Cookie");
            ScnetProvider.Res check = ScnetProvider.resolveSession(session);
            if (!check.ok) return fail(check.error);
            session.userName = check.userName;
            session.mobile = check.userMobile;
            store.saveScnet(session);
            engine.clearCache();
            JSONObject d = ok(true);
            d.put("accountLabel", check.userName + (check.userMobile.isEmpty() ? "" : " · " + check.userMobile));
            return d;
        }
        if ("mass".equals(platform)) {
            String raw = payload.getString("cookie").trim();
            MassProvider.Session session = new MassProvider.Session();
            session.cookie = MassProvider.normalizeCookieHeader(raw);
            session.tenantId = Json.optStr(payload, "tenantId");
            if (session.cookie.isEmpty()) return fail("未识别到有效 Cookie，请粘贴完整 Cookie 字符串");
            MassProvider.Res r = MassProvider.fetchPlans(session);
            if (!r.ok) return fail(r.error);
            session.cookie = r.cookie;
            session.tenantId = r.tenantId;
            store.saveMass(session);
            engine.clearCache();
            JSONObject d = ok(true);
            int active = 0;
            if (r.credits != null) for (MassProvider.Plan p : r.credits.plans) if (p.active) active++;
            d.put("accountLabel", "蚂蚁 Mass（" + active + " 个生效套餐）");
            return d;
        }
        return fail("不支持的平台");
    }

    private String decodeJwtName(String token) {
        try {
            String[] parts = token.split("\\.");
            if (parts.length < 2) return "";
            byte[] json = android.util.Base64.decode(parts[1], android.util.Base64.URL_SAFE | android.util.Base64.NO_WRAP);
            JSONObject jwt = new JSONObject(new String(json, java.nio.charset.StandardCharsets.UTF_8));
            String name = Json.optStr(jwt, "name", "preferred_username");
            return name;
        } catch (Exception e) {
            return "";
        }
    }

    // ---------- 凭证扫码导入 ----------

    /** 扫码导入电脑端凭证：qrText 为 MODELBOARD-EXPORT 二维码原文。 */
    @JavascriptInterface
    public void importCredQr(String qrText, String cbId) {
        new Thread(() -> {
            try {
                if (qrText == null || qrText.trim().isEmpty()) {
                    reply(cbId, fail("二维码内容为空"));
                    return;
                }
                CredImporter.Result r = CredImporter.importFromQr(qrText, store, engine);
                if (r.ok) {
                    JSONObject d = ok(r.summary);
                    d.put("accounts", r.importedAccounts);
                    d.put("scnet", r.importedScnet);
                    d.put("mass", r.importedMass);
                    reply(cbId, d);
                } else {
                    reply(cbId, fail(r.error));
                }
            } catch (Exception e) {
                reply(cbId, fail("导入失败：" + e.getMessage()));
            }
        }, "mb-cred-import").start();
    }

    /** 申请摄像头系统权限：异步等待用户在系统弹窗作答后回传真实结果（含永久拒绝时的 rationale 标记）。 */
    @JavascriptInterface
    public void requestCamera(String cbId) {
        activity.ensureCameraPermissionAsync((granted, shouldShowRationale) -> {
            JSONObject o = new JSONObject();
            try {
                o.put("granted", granted);
                o.put("shouldShowRationale", shouldShowRationale);
            } catch (Exception ignored) {}
            reply(cbId, ok(o));
        });
    }

    /** 跳转本 App 系统设置页（用户勾选「不再询问」后手动开启相机权限）。 */
    @JavascriptInterface
    public void openAppSettings(String cbId) {
        activity.runOnUiThread(() -> {
            try {
                android.content.Intent it = new android.content.Intent(
                        android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                        .setData(android.net.Uri.parse("package:" + activity.getPackageName()));
                activity.startActivity(it);
                reply(cbId, ok(new JSONObject()));
            } catch (Exception e) {
                reply(cbId, fail("无法打开应用设置页"));
            }
        });
    }

    /** 查询摄像头权限当前状态。 */
    @JavascriptInterface
    public void cameraStatus(String cbId) {
        activity.runOnUiThread(() -> {
            boolean granted = true;
            if (android.os.Build.VERSION.SDK_INT >= 23) {
                granted = activity.checkSelfPermission(android.Manifest.permission.CAMERA)
                        == android.content.pm.PackageManager.PERMISSION_GRANTED;
            }
            JSONObject o = new JSONObject();
            try { o.put("granted", granted); } catch (Exception ignored) {}
            reply(cbId, ok(o));
        });
    }

    // ---------- 检查更新（GitHub Releases） ----------

    @JavascriptInterface
    public void getAppVersion(String cbId) {
        JSONObject o = new JSONObject();
        try {
            o.put("versionName", UpdateChecker.currentVersion(activity));
            o.put("versionCode", UpdateChecker.currentVersionCode(activity));
        } catch (Exception ignored) {}
        reply(cbId, ok(o));
    }

    /** 检查 GitHub 最新 Release（网络，异步）。 */
    @JavascriptInterface
    public void checkUpdate(String cbId) {
        new Thread(() -> {
            UpdateChecker.VersionInfo v = UpdateChecker.checkLatest(activity);
            JSONObject o = new JSONObject();
            try {
                o.put("ok", v.ok);
                o.put("hasUpdate", v.hasUpdate);
                o.put("current", UpdateChecker.currentVersion(activity));
                o.put("latest", v.versionName);
                o.put("tagName", v.tagName);
                o.put("notes", v.notes);
                o.put("publishedAt", v.publishedAt);
                o.put("apkUrl", v.apkUrl);
                o.put("apkSize", v.apkSize);
                if (!v.error.isEmpty()) o.put("error", v.error);
            } catch (Exception ignored) {}
            reply(cbId, v.ok ? ok(o) : fail(v.error));
        }, "mb-check-update").start();
    }

    /** 下载最新 APK（DownloadManager，异步）。 */
    @JavascriptInterface
    public void downloadUpdate(String cbId) {
        new Thread(() -> {
            UpdateChecker.VersionInfo v = UpdateChecker.checkLatest(activity);
            if (!v.ok) {
                reply(cbId, fail(v.error.isEmpty() ? "未获取到最新版本信息" : v.error));
                return;
            }
            long id = UpdateChecker.download(activity, v.apkUrl, v.versionName);
            if (id <= 0) {
                reply(cbId, fail("创建下载任务失败"));
                return;
            }
            UpdateChecker.currentDownloadId = id;
            JSONObject o = new JSONObject();
            try { o.put("downloadId", id); o.put("latest", v.versionName); } catch (Exception ignored) {}
            reply(cbId, ok(o));
        }, "mb-download-update").start();
    }

    /** 查询下载进度状态：status = running/done/failed/none。 */
    @JavascriptInterface
    public void updateDownloadStatus(String cbId) {
        int s = UpdateChecker.downloadStatus(activity, UpdateChecker.currentDownloadId);
        JSONObject o = new JSONObject();
        try {
            o.put("status", s == 1 ? "done" : s == 0 ? "running" : s == -1 ? "failed" : "none");
        } catch (Exception ignored) {}
        reply(cbId, ok(o));
    }

    /** 安装已下载的 APK（未授权未知来源时返回 needPermission=true）。 */
    @JavascriptInterface
    public void installUpdate(String cbId) {
        activity.runOnUiThread(() -> {
            try {
                if (!UpdateChecker.canInstall(activity)) {
                    UpdateChecker.requestInstallPermission(activity);
                    JSONObject o = new JSONObject();
                    try { o.put("needPermission", true); } catch (Exception ignored) {}
                    reply(cbId, ok(o));
                    return;
                }
                java.io.File apk = UpdateChecker.downloadedApk(activity, UpdateChecker.currentDownloadId);
                if (apk == null) {
                    reply(cbId, fail("更新包尚未下载完成"));
                    return;
                }
                UpdateChecker.install(activity, apk);
                JSONObject o = new JSONObject();
                try { o.put("started", true); } catch (Exception ignored) {}
                reply(cbId, ok(o));
            } catch (Exception e) {
                reply(cbId, fail("安装失败：" + e.getMessage()));
            }
        });
    }

    // ---------- 签到 ----------

    @JavascriptInterface
    public void runCheckin(String target, String cbId) {
        new Thread(() -> {
            try {
                List<Engine.CheckinOutcome> results = engine.runCheckin(target);
                JSONArray arr = new JSONArray();
                for (Engine.CheckinOutcome r : results) {
                    JSONObject o = new JSONObject();
                    o.put("provider", r.provider);
                    o.put("ok", r.ok);
                    o.put("outcome", r.outcome);
                    o.put("credit", r.credit);
                    o.put("message", r.message);
                    arr.put(o);
                }
                JSONObject d = ok(arr);
                d.put("results", arr);
                reply(cbId, d);
            } catch (Exception e) {
                reply(cbId, fail(String.valueOf(e.getMessage())));
            }
        }, "mb-checkin").start();
    }

    // ---------- 设置 ----------

    @JavascriptInterface
    public void getSettings(String cbId) {
        try {
            JSONObject o = new JSONObject();
            o.put("time", scheduler.getTime());
            reply(cbId, ok(o));
        } catch (Exception e) {
            reply(cbId, fail(String.valueOf(e.getMessage())));
        }
    }

    @JavascriptInterface
    public void setCheckinTime(String time, String cbId) {
        try {
            if (!time.matches("^([01]\\d|2[0-3]):[0-5]\\d$")) {
                reply(cbId, fail("时间格式应为 HH:MM"));
                return;
            }
            scheduler.setTime(time);
            reply(cbId, ok(true));
        } catch (Exception e) {
            reply(cbId, fail(String.valueOf(e.getMessage())));
        }
    }

    /** 下次签到时间（供 UI 展示）。 */
    @JavascriptInterface
    public void getNextRun(String cbId) {
        long at = Scheduler.nextRunAt(scheduler.getTime(), System.currentTimeMillis());
        JSONObject o = new JSONObject();
        try { o.put("nextRunAt", at); } catch (Exception ignored) {}
        reply(cbId, ok(o));
    }

    // ---------- 登录 URL（WorkBuddy OAuth / QwenWork 设备码） ----------

    @JavascriptInterface
    public void getLoginUrl(String platform, String cbId) {
        try {
            if ("qwenwork".equals(platform)) {
                String verifier = SecureStore.randomToken(48);
                String challenge = QwenWorkProvider.s256Challenge(verifier);
                String nonce = java.util.UUID.randomUUID().toString();
                String machineId = java.util.UUID.randomUUID().toString();
                String url = String.format(java.util.Locale.US, QwenWorkProvider.DEVICE_AUTH_URL,
                        java.net.URLEncoder.encode(challenge, "UTF-8"),
                        java.net.URLEncoder.encode(nonce, "UTF-8"),
                        java.net.URLEncoder.encode(machineId, "UTF-8"));
                // 保存 nonce/verifier 供轮询
                activity.storeFlow("qw:" + nonce, verifier);
                JSONObject o = new JSONObject();
                o.put("url", url);
                o.put("nonce", nonce);
                o.put("method", "device");
                reply(cbId, ok(o));
                return;
            }
            reply(cbId, fail("该平台请在账号页粘贴 Token / Cookie 绑定"));
        } catch (Exception e) {
            reply(cbId, fail(String.valueOf(e.getMessage())));
        }
    }

    /** 用系统浏览器打开外部链接（官方授权页）。 */
    @JavascriptInterface
    public void openUrl(String url, String cbId) {
        if (url == null || !(url.startsWith("https://") || url.startsWith("http://"))) {
            reply(cbId, fail("链接不合法"));
            return;
        }
        activity.openExternal(url);
        JSONObject o = new JSONObject();
        try { o.put("opened", true); } catch (Exception ignored) {}
        reply(cbId, ok(o));
    }

    // ---------- WorkBuddy 官方 OAuth（手机本机直连，无需电脑） ----------

    /** 第一步：向官方申请 state + 授权页 URL，并用系统浏览器打开授权页。 */
    @JavascriptInterface
    public void wbStartAuth(final String platform, final String cbId) {
        new Thread(() -> {
            try {
                WorkBuddyAuth.StateRes s = WorkBuddyAuth.startState(platform);
                if (!s.ok) {
                    reply(cbId, fail(s.error));
                    return;
                }
                activity.storeFlow("wb:" + s.state, "1");
                activity.openExternal(s.authUrl);
                JSONObject d = new JSONObject();
                d.put("state", s.state);
                d.put("authUrl", s.authUrl);
                d.put("platform", platform);
                d.put("method", "web-oauth");
                reply(cbId, ok(d));
            } catch (Exception e) {
                reply(cbId, fail("发起官方授权失败：" + e.getMessage()));
            }
        }, "mb-wb-start").start();
    }

    /**
     * 第二步：轮询一次授权结果。pending=true 表示用户尚未在浏览器完成登录；
     * 拿到 token 后继续拉取账号资料、官方接口实测、落盘，一次性返回结果。
     */
    @JavascriptInterface
    public void wbPollAuth(final String platform, final String state, final String cbId) {
        new Thread(() -> {
            try {
                WorkBuddyAuth.PollRes p = WorkBuddyAuth.pollOnce(platform, state);
                if (!p.ok) {
                    reply(cbId, fail(p.error));
                    return;
                }
                if (p.pending) {
                    JSONObject pending = new JSONObject();
                    pending.put("ok", true);
                    pending.put("pending", true);
                    reply(cbId, pending);
                    return;
                }
                JSONObject result = completeWorkBuddyLogin(platform, state, p);
                reply(cbId, result);
            } catch (Exception e) {
                reply(cbId, fail("授权结果处理失败：" + e.getMessage()));
            }
        }, "mb-wb-poll").start();
    }

    private JSONObject completeWorkBuddyLogin(String platform, String state, WorkBuddyAuth.PollRes p) throws Exception {
        String access = p.access;
        String domain = p.domain;
        String enterpriseId = p.enterpriseId;

        // 拉取账号资料（最多重试 ~20 秒）
        JSONObject who = null;
        long deadline = System.currentTimeMillis() + 20000;
        while (System.currentTimeMillis() < deadline) {
            who = WorkBuddyAuth.fetchAccount(platform, access, domain, state);
            if (who != null && !Json.optStr(who, "uid").isEmpty()) break;
            try { Thread.sleep(1500); } catch (InterruptedException ignored) {}
        }
        String uid = who == null ? "" : Json.optStr(who, "uid");
        if (uid.isEmpty()) uid = WorkBuddyAuth.jwtSub(access);
        if (uid.isEmpty()) return fail("未获取到账号 UID，请重试登录");
        if (who != null && Json.optStr(who, "enterpriseId").length() > 0) enterpriseId = Json.optStr(who, "enterpriseId");

        JSONObject auth = new JSONObject();
        auth.put("provider", platform);
        auth.put("access", access);
        auth.put("refresh", p.refresh);
        auth.put("expires", p.expiresAt > 0 ? p.expiresAt : System.currentTimeMillis() + 28L * 86400000L);
        auth.put("domain", domain);
        auth.put("uid", uid);
        auth.put("enterpriseId", enterpriseId);

        WorkBuddyProvider.Auth a = WorkBuddyProvider.Auth.fromJson(auth);
        a.provider = platform;
        WorkBuddyProvider.MeterRes pkg = WorkBuddyProvider.fetchPackages(a, "workbuddy-ai".equals(platform) ? "intl" : "cn");
        if (!pkg.ok) {
            WorkBuddyProvider.CheckinStatus st = WorkBuddyProvider.fetchCheckinStatus(a);
            if (!st.ok) return fail("凭证验证未通过：" + (pkg.error.isEmpty() ? st.error : pkg.error));
        }

        String label = who == null ? "" : Json.optStr(who, "nickname", "phoneNumber", "name");
        if (label.isEmpty()) label = WorkBuddyAuth.jwtName(access);
        if (label.isEmpty()) label = "账号 ·" + uid.substring(Math.max(0, uid.length() - 4));

        AccountStore.Entry entry = new AccountStore.Entry();
        entry.key = platform + ":" + uid;
        entry.uid = uid;
        entry.label = label;
        entry.auth = auth;
        AccountStore.Entry saved = store.upsert(platform, entry, "key");
        engine.clearCache();

        JSONObject d = ok(true);
        d.put("accountLabel", saved.label);
        d.put("uid", uid);
        d.put("platform", platform);
        return d;
    }

    // ---------- SCNet 短信验证码登录（手机本机直连，无需电脑） ----------

    private ScnetSmsLogin scnetSms = new ScnetSmsLogin();

    /** 发送 SCNet 短信验证码。 */
    @JavascriptInterface
    public void scnetSmsSend(final String phone, final String cbId) {
        new Thread(() -> {
            try {
                JSONObject r = scnetSms.send(phone);
                if (r.optBoolean("ok")) {
                    JSONObject d = ok(true);
                    d.put("phone", Json.optStr(r, "phone"));
                    reply(cbId, d);
                } else {
                    reply(cbId, fail(Json.optStr(r, "error")));
                }
            } catch (Exception e) {
                reply(cbId, fail("发送失败：" + e.getMessage()));
            }
        }, "mb-scnet-sms").start();
    }

    /** 提交 SCNet 短信验证码并保存会话。 */
    @JavascriptInterface
    public void scnetSmsSubmit(final String code, final String cbId) {
        new Thread(() -> {
            try {
                JSONObject r = scnetSms.submit(code, store, engine);
                if (r.optBoolean("ok")) {
                    JSONObject d = ok(true);
                    d.put("accountLabel", Json.optStr(r, "accountLabel"));
                    reply(cbId, d);
                } else {
                    reply(cbId, fail(Json.optStr(r, "error")));
                }
            } catch (Exception e) {
                reply(cbId, fail("验证码登录失败：" + e.getMessage()));
            }
        }, "mb-scnet-sms-submit").start();
    }

    // ---------- 离线同步密文导入（不依赖电脑在线/同一网络） ----------

    @JavascriptInterface
    public void importOfflineCred(final String blobText, final String cbId) {
        new Thread(() -> {
            try {
                if (blobText == null || blobText.trim().isEmpty()) {
                    reply(cbId, fail("密文内容为空"));
                    return;
                }
                CredImporter.Result r = OfflineCredImporter.importBlob(blobText, store, engine);
                if (r.ok) {
                    JSONObject d = ok(r.summary);
                    d.put("summary", r.summary);
                    d.put("accounts", r.importedAccounts);
                    d.put("scnet", r.importedScnet);
                    d.put("mass", r.importedMass);
                    reply(cbId, d);
                } else {
                    reply(cbId, fail(r.error));
                }
            } catch (Exception e) {
                reply(cbId, fail("导入失败：" + e.getMessage()));
            }
        }, "mb-offline-import").start();
    }

    /** QwenWork 设备码轮询（登录完成后调用）。 */
    @JavascriptInterface
    public void pollQwenLogin(String nonce, String cbId) {
        String verifier = activity.takeFlow("qw:" + nonce);
        if (verifier == null) {
            reply(cbId, fail("登录会话不存在或已过期"));
            return;
        }
        new Thread(() -> {
            String token = QwenWorkProvider.pollDeviceToken(nonce, verifier);
            if (token == null) {
                JSONObject pending = new JSONObject();
                try { pending.put("ok", true); pending.put("pending", true); } catch (Exception ignored) {}
                reply(cbId, pending);
                return;
            }
            try {
                JSONObject payload = new JSONObject();
                payload.put("deviceToken", token);
                JSONObject r = handleLogin("qwenwork", payload);
                reply(cbId, r);
            } catch (Exception e) {
                reply(cbId, fail(String.valueOf(e.getMessage())));
            }
        }, "mb-qw-poll").start();
    }
}

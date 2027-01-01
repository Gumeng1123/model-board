package com.modelboard.board.app;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.Calendar;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.Random;

/**
 * 每日签到调度：每天 HH:MM（默认 09:20）+ 随机抖动；失败 30 分钟重试，最多 10 次，最晚 23:30。
 * 对应 PC 端 scheduledTimeMs / tickScheduler 语义，用 AlarmManager 精确闹钟实现。
 */
public final class Scheduler {
    public static final String ACTION_RUN = "com.modelboard.board.app.RUN_CHECKIN";
    public static final String ACTION_BOOT = "android.intent.action.BOOT_COMPLETED";
    private static final String PREFS = "mb_scheduler";
    private static final long RETRY_INTERVAL_MS = 30 * 60_000L;
    private static final int RETRY_MAX = 10;

    private final Context ctx;
    private final AccountStore store;
    private final Engine engine;

    public Scheduler(Context ctx, AccountStore store, Engine engine) {
        this.ctx = ctx;
        this.store = store;
        this.engine = engine;
    }

    // ---------- 计划时间 ----------

    /** 当日计划时间（含按日期哈希的稳定抖动，对应 dayJitter）；若已过返回明日。 */
    public static long nextRunAt(String timeStr, long fromMs) {
        String[] hm = timeStr.split(":");
        int hh = hm.length == 2 ? clamp(Integer.parseInt(hm[0]), 0, 23) : 9;
        int mm = hm.length == 2 ? clamp(Integer.parseInt(hm[1]), 0, 59) : 20;
        Calendar today = Calendar.getInstance();
        today.setTimeInMillis(fromMs);
        String dateKey = new SimpleDateFormat("yyyy-MM-dd", Locale.US).format(new Date(fromMs));
        int jitter = dayJitter(dateKey + "|" + timeStr + "|8", 8);
        Calendar plan = Calendar.getInstance();
        plan.set(today.get(Calendar.YEAR), today.get(Calendar.MONTH), today.get(Calendar.DAY_OF_MONTH), hh, mm, 0);
        plan.set(Calendar.MILLISECOND, 0);
        plan.add(Calendar.MINUTE, jitter);
        long t = plan.getTimeInMillis();
        if (t > fromMs) return t;
        // 明日
        Calendar tomorrow = Calendar.getInstance();
        tomorrow.setTimeInMillis(fromMs);
        tomorrow.add(Calendar.DAY_OF_MONTH, 1);
        String tKey = new SimpleDateFormat("yyyy-MM-dd", Locale.US).format(tomorrow.getTime());
        int j2 = dayJitter(tKey + "|" + timeStr + "|8", 8);
        tomorrow.set(Calendar.HOUR_OF_DAY, hh);
        tomorrow.set(Calendar.MINUTE, mm);
        tomorrow.set(Calendar.SECOND, 0);
        tomorrow.set(Calendar.MILLISECOND, 0);
        tomorrow.add(Calendar.MINUTE, j2);
        return tomorrow.getTimeInMillis();
    }

    private static int clamp(int v, int lo, int hi) {
        return Math.max(lo, Math.min(hi, v));
    }

    private static int dayJitter(String key, int max) {
        int h = 0x811C9DC5; // FNV-1a offset basis（2166136261 的 32 位回绕值）
        for (char ch : key.toCharArray()) {
            long prod = (long) (h ^ (int) ch) * 16777619L; // Math.imul 语义（32 位回绕）
            h = (int) prod;
        }
        return Math.abs(h) % (max + 1);
    }

    // ---------- 闹钟 ----------

    public void scheduleNext() {
        String time = timeOf();
        long at = nextRunAt(time, System.currentTimeMillis());
        AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
        PendingIntent pi = runPendingIntent(true);
        try {
            if (Build.VERSION.SDK_INT >= 31 && !am.canScheduleExactAlarms()) {
                am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
            } else if (Build.VERSION.SDK_INT >= 23) {
                am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
            } else {
                am.setExact(AlarmManager.RTC_WAKEUP, at, pi);
            }
        } catch (SecurityException e) {
            am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
        }
        saveState("nextAt", at);
    }

    public void cancel() {
        AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
        am.cancel(runPendingIntent(true));
    }

    private PendingIntent runPendingIntent(boolean recreate) {
        Intent it = new Intent(ctx, CheckinReceiver.class);
        it.setAction(ACTION_RUN);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getBroadcast(ctx, 1001, it, flags);
    }

    private String timeOf() {
        return ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                .getString("time", "09:20");
    }

    public void setTime(String time) {
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString("time", time).apply();
        scheduleNext();
    }

    public String getTime() {
        return timeOf();
    }

    private void saveState(String k, long v) {
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putLong(k, v).apply();
    }

    private long getState(String k) {
        return ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getLong(k, 0L);
    }

    // ---------- 执行 ----------

    /** 由 CheckinReceiver 调用（已在后台）。 */
    public void onAlarm() {
        String today = AccountStore.todayKey();
        // 已完成则重排明日
        if (today.equals(ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString("doneDate", ""))) {
            scheduleNext();
            return;
        }
        // 有可执行渠道吗？
        boolean hasWb = !store.list("workbuddy").isEmpty() || !store.list("workbuddy-ai").isEmpty();
        boolean hasScnet = store.scnetBound();
        if (!hasWb && !hasScnet) {
            markDone(today);
            scheduleNext();
            return;
        }
        // 首次执行：全部渠道
        List<Engine.CheckinOutcome> results = engine.runCheckin("all");
        boolean allOk = true;
        for (Engine.CheckinOutcome r : results) {
            boolean okish = r.ok || "inactive".equals(r.outcome) || "ineligible".equals(r.outcome);
            if (!okish) allOk = false;
        }
        if (allOk) {
            markDone(today);
            clearRetry();
        } else {
            // 安排 30 分钟后重试（最晚 23:30，最多 10 次）
            int count = (int) getState("retryCount");
            long cutoff = cutoffToday();
            long now = System.currentTimeMillis();
            if (count + 1 <= RETRY_MAX && now + RETRY_INTERVAL_MS <= cutoff) {
                ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                        .putLong("retryCount", count + 1)
                        .putLong("retryAt", now + RETRY_INTERVAL_MS)
                        .apply();
                AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
                PendingIntent pi = runPendingIntent(true);
                try {
                    if (Build.VERSION.SDK_INT >= 23) am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, now + RETRY_INTERVAL_MS, pi);
                    else am.setExact(AlarmManager.RTC_WAKEUP, now + RETRY_INTERVAL_MS, pi);
                } catch (SecurityException ignored) {}
            } else {
                clearRetry();
                markDone(today); // 超限不再无限重试
            }
        }
        scheduleNext();
    }

    /** 重试到期（retryAt 已过）。 */
    public boolean retryDue() {
        long retryAt = getState("retryAt");
        return retryAt > 0 && System.currentTimeMillis() >= retryAt;
    }

    public void clearRetry() {
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                .remove("retryCount").remove("retryAt").apply();
    }

    private void markDone(String date) {
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString("doneDate", date).apply();
    }

    /** 供 CheckinService 调用的公开完成标记。 */
    public void markDonePublic(String date) {
        markDone(date);
    }

    private long cutoffToday() {
        Calendar c = Calendar.getInstance();
        c.set(Calendar.HOUR_OF_DAY, 23);
        c.set(Calendar.MINUTE, 30);
        c.set(Calendar.SECOND, 0);
        c.set(Calendar.MILLISECOND, 0);
        return c.getTimeInMillis();
    }

    // ---------- 开机恢复 ----------

    public static final class BootReceiver extends BroadcastReceiver {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (!ACTION_BOOT.equals(intent.getAction()) && !"android.intent.action.QUICKBOOT_POWERON".equals(intent.getAction())) return;
            try {
                SecureStore ss = new SecureStore(context);
                AccountStore store = new AccountStore(ss);
                Engine engine = new Engine(store);
                Scheduler s = new Scheduler(context, store, engine);
                s.scheduleNext();
            } catch (Exception ignored) {}
        }
    }

    // ---------- 闹钟接收器 ----------

    public static final class CheckinReceiver extends BroadcastReceiver {
        @Override
        public void onReceive(Context context, Intent intent) {
            String action = intent == null ? "" : String.valueOf(intent.getAction());
            if (!ACTION_RUN.equals(action)) return;
            // 拉起前台服务执行（网络请求耗时，广播进程随时可能被杀）
            android.util.Log.i("ModelBoard", "checkin alarm fired");
            try {
                Intent svc = new Intent(context, CheckinService.class);
                if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(svc);
                else context.startService(svc);
            } catch (Exception ignored) {}
        }
    }
}

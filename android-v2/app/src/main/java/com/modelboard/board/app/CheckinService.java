package com.modelboard.board.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Intent;
import android.os.Build;
import android.os.IBinder;

import org.json.JSONObject;

import java.util.List;

/**
 * 签到前台服务：闹钟触发后在此执行网络请求（免于进程被杀），
 * 结果以通知形式反馈；完成后自动停止。
 */
public final class CheckinService extends Service {
    private static final String CHANNEL_ID = "modelboard_checkin";
    private static final int NOTIF_ID = 2001;

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "每日签到", NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("执行每日签到任务");
            getSystemService(NotificationManager.class).createNotificationChannel(ch);
        }
        Notification n;
        if (Build.VERSION.SDK_INT >= 26) {
            n = new Notification.Builder(this, CHANNEL_ID)
                    .setContentTitle("ModelBoard 签到")
                    .setContentText("正在执行每日签到…")
                    .setSmallIcon(android.R.drawable.stat_notify_sync)
                    .setOngoing(true)
                    .build();
        } else {
            n = new Notification.Builder(this)
                    .setContentTitle("ModelBoard 签到")
                    .setContentText("正在执行每日签到…")
                    .setSmallIcon(android.R.drawable.stat_notify_sync)
                    .setOngoing(true)
                    .build();
        }
        startForeground(NOTIF_ID, n);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        final Service self = this;
        new Thread(() -> {
            List<Engine.CheckinOutcome> results = null;
            try {
                SecureStore ss = new SecureStore(self);
                AccountStore store = new AccountStore(ss);
                Engine engine = new Engine(store);
                Scheduler scheduler = new Scheduler(self, store, engine);
                results = engine.runCheckin("all");
                scheduler.markDonePublic(AccountStore.todayKey());
                scheduler.clearRetry();
                scheduler.scheduleNext();
            } catch (Exception e) {
                android.util.Log.e("ModelBoard", "checkin service failed", e);
            }
            notifyResult(results);
            stopSelf();
        }, "mb-checkin").start();
        return START_NOT_STICKY;
    }

    private void notifyResult(List<Engine.CheckinOutcome> results) {
        try {
            NotificationManager nm = getSystemService(NotificationManager.class);
            String title = "每日签到完成";
            StringBuilder sb = new StringBuilder();
            boolean anyFail = false;
            if (results != null) {
                for (Engine.CheckinOutcome r : results) {
                    if (sb.length() > 0) sb.append("；");
                    String tag = "workbuddy".equals(r.provider) ? "WB国内"
                            : "workbuddy-ai".equals(r.provider) ? "WB国际"
                            : "scnet".equals(r.provider) ? "SCNet" : r.provider;
                    sb.append(tag).append(' ').append(r.message.isEmpty() ? r.outcome : r.message);
                    if (!r.ok && !"inactive".equals(r.outcome) && !"ineligible".equals(r.outcome)) anyFail = true;
                }
            }
            if (results == null || results.isEmpty()) {
                sb.append("无待执行渠道");
            }
            if (anyFail) title = "签到有失败项，点击查看";
            String text = sb.toString();
            if (text.length() > 180) text = text.substring(0, 177) + "…";
            Notification.Builder b;
            if (Build.VERSION.SDK_INT >= 26) {
                b = new Notification.Builder(this, CHANNEL_ID);
            } else {
                b = new Notification.Builder(this);
                b.setPriority(Notification.PRIORITY_DEFAULT);
            }
            b.setContentTitle(title).setContentText(text).setStyle(new Notification.BigTextStyle().bigText(text))
                    .setSmallIcon(android.R.drawable.ic_dialog_info).setAutoCancel(true);
            nm.notify(2002, b.build());
        } catch (Exception ignored) {}
    }
}

package com.modelboard.board.app;

import org.json.JSONArray;
import org.json.JSONObject;

import android.app.DownloadManager;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Environment;

import java.io.File;

/**
 * 检查更新（GitHub Releases）：
 *  - checkLatest(): GET https://api.github.com/repos/{owner}/{repo}/releases/latest，
 *    比较 tag 与当前 versionName（语义化：逐段数值比较），返回新版本信息与 APK 资产下载地址。
 *  - download(): 交给系统 DownloadManager 下载 APK（公开 Downloads 目录，带通知），返回 downloadId。
 *  - install(): 从下载文件触发安装（未知名来源授权时先跳转授权页）。
 * 仓库地址内置（Gumeng1123/model-board），资产命名 ModelBoard-Mobile-<ver>.apk。
 */
public final class UpdateChecker {

    public static final String REPO_OWNER = "Gumeng1123";
    public static final String REPO_NAME = "model-board";
    private static final String LATEST_API =
            "https://api.github.com/repos/" + REPO_OWNER + "/" + REPO_NAME + "/releases/latest";

    /** 版本信息。 */
    public static final class VersionInfo {
        public boolean ok;
        public String error = "";
        public boolean hasUpdate;      // 远端比本地新
        public String tagName = "";    // 如 v2.2.0
        public String versionName = "";// 如 2.2.0
        public String notes = "";      // release notes（body 原文）
        public String apkUrl = "";     // asset 直链（browser_download_url）
        public long apkSize;
        public String publishedAt = "";
    }

    /** 当前版本名：优先读 PackageManager 系统真实值（不受手工 BuildConfig 漏改影响），回退 BuildConfig。 */
    public static String currentVersion() {
        return currentVersion(null);
    }

    public static String currentVersion(Context ctx) {
        if (ctx != null) {
            try {
                String v = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0).versionName;
                if (v != null && !v.trim().isEmpty()) return v.trim();
            } catch (Throwable ignored) {}
        }
        try {
            return BuildConfig.VERSION_NAME;
        } catch (Throwable t) {
            return "0.0.0";
        }
    }

    public static int currentVersionCode() {
        return currentVersionCode(null);
    }

    public static int currentVersionCode(Context ctx) {
        if (ctx != null) {
            try {
                android.content.pm.PackageInfo pi = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
                return android.os.Build.VERSION.SDK_INT >= 28 ? (int) pi.getLongVersionCode() : pi.versionCode;
            } catch (Throwable ignored) {}
        }
        try {
            return BuildConfig.VERSION_CODE;
        } catch (Throwable t) {
            return 0;
        }
    }

    /** 语义化版本比较：a > b 返回正数。非数值段按字符串比较。 */
    static int compareVersions(String a, String b) {
        String[] pa = normalize(a).split("\\.");
        String[] pb = normalize(b).split("\\.");
        int n = Math.max(pa.length, pb.length);
        for (int i = 0; i < n; i++) {
            String sa = i < pa.length ? pa[i] : "0";
            String sb = i < pb.length ? pb[i] : "0";
            try {
                long la = Long.parseLong(sa), lb = Long.parseLong(sb);
                if (la != lb) return la > lb ? 1 : -1;
            } catch (NumberFormatException e) {
                int c = sa.compareTo(sb);
                if (c != 0) return c;
            }
        }
        return 0;
    }

    private static String normalize(String v) {
        String s = v == null ? "0" : v.trim().toLowerCase();
        // 兼容 v2.3.1 / mobile-v2.3.1 等 tag 格式：优先提取首个 x.y.z 数字段
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("(\\d+(?:\\.\\d+)+)").matcher(s);
        if (m.find()) return m.group(1);
        if (s.startsWith("v")) s = s.substring(1);
        return s.isEmpty() ? "0" : s;
    }

    /** 查询 GitHub 最新 Release。网络调用，勿在主线程执行。 */
    public static VersionInfo checkLatest() {
        return checkLatest(null);
    }

    public static VersionInfo checkLatest(Context ctx) {
        VersionInfo out = new VersionInfo();
        try {
            java.util.Map<String, String> headers = new java.util.LinkedHashMap<>();
            headers.put("Accept", "application/vnd.github+json");
            headers.put("Cache-Control", "no-cache");
            headers.put("User-Agent", "ModelBoard-Mobile/" + currentVersion(ctx));
            Http.Resp r = Http.get(LATEST_API, headers, 15000);
            if (r.status == 404) {
                out.error = "仓库还没有发布过 Release";
                return out;
            }
            if (!r.ok) {
                out.error = "GitHub 接口返回 " + r.status + (r.status == 403 ? "（可能触发了限流，请稍后再试）" : "");
                return out;
            }
            JSONObject j = r.json();
            if (j == null) {
                out.error = "响应解析失败";
                return out;
            }
            out.tagName = Json.optStr(j, "tag_name");
            out.notes = Json.optStr(j, "body");
            out.publishedAt = Json.optStr(j, "published_at");
            out.versionName = normalize(out.tagName);
            // 找 .apk 资产（browser_download_url 直链）
            JSONArray assets = j.optJSONArray("assets");
            if (assets != null) {
                for (int i = 0; i < assets.length(); i++) {
                    JSONObject a = Json.obj(assets.opt(i));
                    if (a == null) continue;
                    String name = Json.optStr(a, "name");
                    if (name.toLowerCase().endsWith(".apk")) {
                        out.apkUrl = Json.optStr(a, "browser_download_url");
                        out.apkSize = a.optLong("size", 0L);
                        break; // 取第一个 APK（仓库只发布最新一个）
                    }
                }
            }
            if (out.apkUrl.isEmpty()) {
                out.error = "最新 Release 未附带 APK 文件";
                return out;
            }
            out.ok = true;
            out.hasUpdate = compareVersions(out.versionName, currentVersion(ctx)) > 0;
            return out;
        } catch (Exception e) {
            out.error = "检查更新失败：" + e.getMessage();
            return out;
        }
    }

    /** 用 DownloadManager 下载 APK，返回 downloadId（-1 表示失败）。 */
    public static long download(Context ctx, String url, String versionName) {
        try {
            File dir = ctx.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
            if (dir == null) dir = ctx.getFilesDir();
            // 先清理旧的同名/旧版文件
            File[] old = dir.listFiles();
            if (old != null) {
                for (File f : old) {
                    if (f.getName().startsWith("ModelBoard-Mobile-") && f.getName().endsWith(".apk")) {
                        //noinspection ResultOfMethodCallIgnored
                        f.delete();
                    }
                }
            }
            String fileName = "ModelBoard-Mobile-" + versionName + ".apk";
            DownloadManager.Request req = new DownloadManager.Request(Uri.parse(url))
                    .setTitle("ModelBoard " + versionName)
                    .setDescription("积分看板独立版更新包")
                    .setMimeType("application/vnd.android.package-archive")
                    .setDestinationInExternalFilesDir(ctx, Environment.DIRECTORY_DOWNLOADS, fileName)
                    .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                    .setAllowedOverMetered(true)
                    .setAllowedOverRoaming(true);
            java.util.Map<String, String> headers = new java.util.LinkedHashMap<>();
            req.addRequestHeader("User-Agent", "ModelBoard-Mobile/" + currentVersion());
            DownloadManager dm = (DownloadManager) ctx.getSystemService(Context.DOWNLOAD_SERVICE);
            return dm.enqueue(req);
        } catch (Exception e) {
            return -1L;
        }
    }

    /** 查询下载状态：返回 0 进行中，1 成功，-1 失败，-2 未找到任务。 */
    public static int downloadStatus(Context ctx, long downloadId) {
        if (downloadId <= 0) return -2;
        try {
            DownloadManager dm = (DownloadManager) ctx.getSystemService(Context.DOWNLOAD_SERVICE);
            Cursor c = dm.query(new DownloadManager.Query().setFilterById(downloadId));
            if (c == null) return -2;
            int status = -2;
            if (c.moveToFirst()) {
                int col = c.getColumnIndex(DownloadManager.COLUMN_STATUS);
                int s = c.getInt(col);
                if (s == DownloadManager.STATUS_SUCCESSFUL) status = 1;
                else if (s == DownloadManager.STATUS_FAILED) status = -1;
                else status = 0;
            }
            c.close();
            return status;
        } catch (Exception e) {
            return -2;
        }
    }

    /** 下载完成的本地文件。 */
    public static File downloadedApk(Context ctx, long downloadId) {
        try {
            DownloadManager dm = (DownloadManager) ctx.getSystemService(Context.DOWNLOAD_SERVICE);
            Cursor c = dm.query(new DownloadManager.Query().setFilterById(downloadId));
            if (c == null) return null;
            File f = null;
            if (c.moveToFirst()) {
                int col = c.getColumnIndex(DownloadManager.COLUMN_LOCAL_URI);
                String uri = c.getString(col);
                if (uri != null) f = new File(Uri.parse(uri).getPath());
            }
            c.close();
            return f != null && f.exists() ? f : null;
        } catch (Exception e) {
            return null;
        }
    }

    /** 触发安装（Android 8+ 需先有「安装未知应用」授权，见 canInstall）。 */
    public static void install(Context ctx, File apk) {
        try {
            // 优先用 DownloadManager 的 content:// Uri（自带读权限，满足 FileUriExposed 限制）
            Uri uri = null;
            if (currentDownloadId > 0) {
                try {
                    uri = ((DownloadManager) ctx.getSystemService(Context.DOWNLOAD_SERVICE))
                            .getUriForDownloadedFile(currentDownloadId);
                } catch (Exception ignored) {}
            }
            if (uri == null) uri = Uri.fromFile(apk);
            Intent it = new Intent(Intent.ACTION_VIEW)
                    .setDataAndType(uri, "application/vnd.android.package-archive")
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(it);
        } catch (Exception ignored) {}
    }

    /** 当前正在处理的下载 id（由 NativeBridge 保存）。 */
    public static long currentDownloadId = -1L;

    /** 是否可以发起安装（Android 8+ 检查未知来源授权）。 */
    public static boolean canInstall(Context ctx) {
        if (android.os.Build.VERSION.SDK_INT >= 26) {
            return ctx.getPackageManager().canRequestPackageInstalls();
        }
        return true;
    }

    /** 跳转「安装未知应用」授权页。 */
    public static void requestInstallPermission(Context ctx) {
        try {
            if (android.os.Build.VERSION.SDK_INT >= 26) {
                Intent it = new Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES)
                        .setData(Uri.parse("package:" + ctx.getPackageName()))
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(it);
            }
        } catch (Exception ignored) {}
    }
}

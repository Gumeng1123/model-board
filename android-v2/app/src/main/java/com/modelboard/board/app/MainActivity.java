package com.modelboard.board.app;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.Window;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * ModelBoard 独立版（v2）：WebView 壳 + 本地静态资源 + JS 原生桥。
 * 与 v1 的区别：无扫码/绑定/SSE 层，页面通过 window.NativeBridge 直接驱动本地引擎。
 */
public final class MainActivity extends Activity {
    private WebView web;
    private AccountStore store;
    private Engine engine;
    private Scheduler scheduler;
    private AssetHttpServer assetServer;
    private final Map<String, String> flows = new ConcurrentHashMap<>();

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        Window w = getWindow();
        if (Build.VERSION.SDK_INT >= 28) {
            w.getAttributes().layoutInDisplayCutoutMode =
                    android.view.WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
        }

        SecureStore secure = new SecureStore(this);
        store = new AccountStore(secure);
        engine = new Engine(store);
        scheduler = new Scheduler(this, store, engine);
        scheduler.scheduleNext(); // 应用启动即校正闹钟

        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setTextZoom(100);
        if (Build.VERSION.SDK_INT >= 29) {
            try { s.setForceDark(WebSettings.FORCE_DARK_OFF); } catch (Throwable ignored) {}
        }
        web.setBackgroundColor(0xFF0B1020);
        web.setWebViewClient(new LocalWebViewClient());
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(final android.webkit.PermissionRequest request) {
                // 扫码导入需要摄像头（getUserMedia）；仅放行摄像头资源请求
                runOnUiThread(() -> {
                    try {
                        for (String res : request.getResources()) {
                            if (android.webkit.PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(res)) {
                                request.grant(request.getResources());
                                return;
                            }
                        }
                        request.deny();
                    } catch (Exception ignored) {
                        try { request.deny(); } catch (Exception ignored2) {}
                    }
                });
            }
        });
        web.addJavascriptInterface(new NativeBridge(this, store, engine, scheduler), "NativeBridge");
        setContentView(web);

        // 引擎快照推送（后台刷新完成时）
        engine.setListener(snap -> {
            WebView v = web;
            if (v != null) {
                v.post(() -> v.evaluateJavascript(
                        "window.__emitSnapshot && window.__emitSnapshot(" + snap.toString() + ");", null));
            }
        });
        // 本地静态服务器（secure context，镜像 v1 模式）
        assetServer = new AssetHttpServer(this, 8399);
        try {
            assetServer.start();
        } catch (Exception ignored) {}
        engine.refreshAsync(false);
        web.loadUrl("http://127.0.0.1:8399/index.html?v=2");
    }

    @Override
    protected void onDestroy() {
        if (web != null) {
            web.destroy();
            web = null;
        }
        if (assetServer != null) {
            assetServer.stop();
            assetServer = null;
        }
        super.onDestroy();
    }

    /** 回退键：WebView 可后退则后退。 */
    @Override
    public void onBackPressed() {
        if (web != null && web.canGoBack()) web.goBack();
        else finish();
    }

    /** 运行时摄像头权限（WebView getUserMedia 前置条件，Android 6.0+）。 */
    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        // WebView 的 getUserMedia 授权由 onPermissionRequest 处理；系统权限弹窗结果由页面自行轮询
    }

    /** 页面申请摄像头权限的入口：WebView getUserMedia 之外，也可通过桥接触发系统弹窗。 */
    public boolean ensureCameraPermission() {
        if (Build.VERSION.SDK_INT >= 23) {
            if (checkSelfPermission(android.Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) return true;
            requestPermissions(new String[]{android.Manifest.permission.CAMERA}, 2901);
            return false;
        }
        return true;
    }

    /** 供 NativeBridge 回传结果（主线程调用 evaluateJavascript）。 */
    public void evalJs(String js) {
        WebView v = web;
        if (v != null) v.evaluateJavascript(js, null);
    }

    // ---------- flow 临时存储（QwenWork 设备码轮询） ----------

    public void storeFlow(String key, String value) {
        flows.put(key, value);
        if (flows.size() > 32) {
            // 简单清理：清除最早写入（近似：非当前 key 的第一个）
            for (String k : flows.keySet()) {
                if (!k.equals(key)) { flows.remove(k); break; }
            }
        }
    }

    public String takeFlow(String key) {
        String v = flows.get(key);
        return v;
    }

    private static final class LocalWebViewClient extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            String url = String.valueOf(request.getUrl());
            // 仅放行本地资产服务器与 QwenWork 登录授权页（外部浏览器语义由系统处理）
            return !url.startsWith("http://127.0.0.1:8399");
        }
    }
}

package com.modelboard.board.app;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.ViewGroup;
import android.view.Window;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * ModelBoard 独立版（v2）：WebView 壳 + 本地静态资源 + JS 原生桥。
 */
public final class MainActivity extends Activity {
    private static final int REQ_CAMERA = 2901;
    private static final String LOCAL_ORIGIN = "http://127.0.0.1:8399";

    public interface CameraPermCallback {
        void onResult(boolean granted, boolean shouldShowRationale);
    }

    private WebView web;
    private AccountStore store;
    private Engine engine;
    private Scheduler scheduler;
    private AssetHttpServer assetServer;
    private final Map<String, String> flows = new ConcurrentHashMap<>();

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final List<CameraPermCallback> cameraCallbacks = new ArrayList<>();
    private boolean cameraPermRequesting = false;
    private boolean isResumed = false;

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

        // 本地静态服务器（secure context）
        assetServer = new AssetHttpServer(this, 8399);
        try {
            assetServer.start();
        } catch (Exception ignored) {}

        createAndAttachWebView();

        // 引擎快照推送（后台刷新完成时）
        engine.setListener(snap -> {
            WebView v = web;
            if (v != null) {
                v.post(() -> v.evaluateJavascript(
                        "window.__emitSnapshot && window.__emitSnapshot(" + snap.toString() + ");", null));
            }
        });
        engine.refreshAsync(false);
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void createAndAttachWebView() {
        WebView v = new WebView(this);
        web = v;
        WebSettings s = v.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setTextZoom(100);
        if (Build.VERSION.SDK_INT >= 29) {
            try { s.setForceDark(WebSettings.FORCE_DARK_OFF); } catch (Throwable ignored) {}
        }
        v.setBackgroundColor(0xFF0B1020);
        v.setWebViewClient(new LocalWebViewClient());
        v.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                runOnUiThread(() -> handleWebPermissionRequest(request));
            }

            @Override
            public void onPermissionRequestCanceled(PermissionRequest request) {
                try { request.deny(); } catch (Throwable ignored) {}
            }
        });
        v.addJavascriptInterface(new NativeBridge(this, store, engine, scheduler), "NativeBridge");
        setContentView(v);
        v.loadUrl(LOCAL_ORIGIN + "/index.html?v=3");
    }

    /** 严格校验来源与系统权限后处理 WebView 的摄像头请求；只放行视频、绝不连带放行麦克风。 */
    private void handleWebPermissionRequest(PermissionRequest request) {
        try {
            String origin = request.getOrigin() != null ? request.getOrigin().toString() : "";
            if (!origin.startsWith(LOCAL_ORIGIN)) {
                request.deny();
                return;
            }
            List<String> videoOnly = new ArrayList<>();
            for (String res : request.getResources()) {
                if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(res)) videoOnly.add(res);
            }
            if (videoOnly.isEmpty()) {
                request.deny();
                return;
            }
            boolean sysGranted = Build.VERSION.SDK_INT < 23
                    || checkSelfPermission(android.Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED;
            if (sysGranted) {
                request.grant(videoOnly.toArray(new String[0]));
            } else {
                // 系统权限未授予时绝不强塞 grant（否则部分机型 WebView 摄像头 native 层会崩溃闪退）；
                // 先拒绝本次请求并主动拉起系统权限申请，用户授权后由页面重试 getUserMedia。
                request.deny();
                ensureCameraPermissionAsync(null);
            }
        } catch (Throwable t) {
            try { request.deny(); } catch (Throwable ignored) {}
        }
    }

    /** WebView 渲染进程崩溃/无响应被系统回收时接管，不让宿主 App 进程被杀掉，而是重建 WebView 恢复界面。 */
    public boolean handleRenderProcessGone(WebView goneView) {
        try {
            if (web != null) {
                android.view.ViewParent vp = web.getParent();
                if (vp instanceof ViewGroup) ((ViewGroup) vp).removeView(web);
                web.removeAllViews();
                web.destroy();
                web = null;
            } else if (goneView != null) {
                try { goneView.destroy(); } catch (Throwable ignored) {}
            }
            cameraCallbacks.clear();
            cameraPermRequesting = false;
            createAndAttachWebView();
            return true;
        } catch (Throwable t) {
            try { finish(); } catch (Throwable ignored) {}
            return true;
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        isResumed = true;
        // 兜底：MIUI/HyperOS 或用户从系统设置页手动授权返回时，若权限弹窗回调丢失，在这里补一次结果分发
        if (cameraPermRequesting && isCameraGranted()) {
            mainHandler.postDelayed(() -> {
                if (cameraPermRequesting && isCameraGranted()) {
                    dispatchCameraPermissionResult(true);
                }
            }, 300);
        }
    }

    @Override
    protected void onPause() {
        isResumed = false;
        // 切后台通知页面停止摄像头采集，避免后台占用摄像头导致下次启动超时或发热
        WebView v = web;
        if (v != null) {
            v.evaluateJavascript("window.__onAppPause && window.__onAppPause();", null);
        }
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        mainHandler.removeCallbacksAndMessages(null);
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

    public boolean isCameraGranted() {
        if (Build.VERSION.SDK_INT < 23) return true;
        try {
            return checkSelfPermission(android.Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED;
        } catch (Exception e) {
            return false;
        }
    }

    public boolean shouldShowCameraRationale() {
        if (Build.VERSION.SDK_INT < 23) return false;
        try {
            return shouldShowRequestPermissionRationale(android.Manifest.permission.CAMERA);
        } catch (Exception e) {
            return false;
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_CAMERA) {
            boolean granted = (grantResults != null && grantResults.length > 0
                    && grantResults[0] == PackageManager.PERMISSION_GRANTED) || isCameraGranted();
            // 给权限服务一点状态同步时间（部分机型回调早于 checkSelfPermission 刷新）
            mainHandler.postDelayed(() -> dispatchCameraPermissionResult(isCameraGranted() || granted), 120);
        }
    }

    private void dispatchCameraPermissionResult(boolean granted) {
        if (!cameraPermRequesting && cameraCallbacks.isEmpty()) return;
        cameraPermRequesting = false;
        boolean rationale = shouldShowCameraRationale();
        List<CameraPermCallback> copy = new ArrayList<>(cameraCallbacks);
        cameraCallbacks.clear();
        for (CameraPermCallback cb : copy) {
            try { cb.onResult(granted, rationale); } catch (Throwable ignored) {}
        }
    }

    /**
     * 申请系统摄像头权限并在用户作答后回调真实结果（合并并发请求，防止重复弹窗）。
     * cb 可为 null（仅触发系统弹窗）。
     */
    public void ensureCameraPermissionAsync(CameraPermCallback cb) {
        mainHandler.post(() -> {
            if (isCameraGranted()) {
                if (cb != null) cb.onResult(true, false);
                return;
            }
            if (cb != null) cameraCallbacks.add(cb);
            if (cameraPermRequesting) return;
            cameraPermRequesting = true;
            try {
                requestPermissions(new String[]{android.Manifest.permission.CAMERA}, REQ_CAMERA);
                // 超时兜底（90 秒）：防止弹窗被系统异常吞掉导致桥 Promise 永久挂起
                mainHandler.postDelayed(() -> {
                    if (cameraPermRequesting) {
                        boolean granted = isCameraGranted();
                        if (granted || !isResumed) {
                            dispatchCameraPermissionResult(granted);
                        } else {
                            // 用户长时间未操作：不强制关弹窗，再等下一次 onRequestPermissionsResult 或超时结束
                            mainHandler.postDelayed(() -> {
                                if (cameraPermRequesting) dispatchCameraPermissionResult(isCameraGranted());
                            }, 90_000);
                        }
                    }
                }, 90_000);
            } catch (Throwable t) {
                cameraPermRequesting = false;
                List<CameraPermCallback> copy = new ArrayList<>(cameraCallbacks);
                cameraCallbacks.clear();
                for (CameraPermCallback c : copy) {
                    try { c.onResult(false, shouldShowCameraRationale()); } catch (Throwable ignored) {}
                }
            }
        });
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
            for (String k : flows.keySet()) {
                if (!k.equals(key)) { flows.remove(k); break; }
            }
        }
    }

    public String takeFlow(String key) {
        return flows.get(key);
    }

    private final class LocalWebViewClient extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            String url = String.valueOf(request.getUrl());
            if (url.startsWith(LOCAL_ORIGIN)) return false;
            // 外部授权页（官方登录页等）交给系统浏览器打开：WebView 内直接跳转会失败
            openExternal(url);
            return true;
        }

        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            return MainActivity.this.handleRenderProcessGone(view);
        }
    }

    /** 用系统浏览器打开外部链接（官方授权页 / 手机短信登录兜底）。失败回落到 WebView 内提示。 */
    public void openExternal(String url) {
        if (url == null || !(url.startsWith("https://") || url.startsWith("http://"))) return;
        mainHandler.post(() -> {
            try {
                android.content.Intent it = new android.content.Intent(android.content.Intent.ACTION_VIEW,
                        android.net.Uri.parse(url));
                it.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(it);
            } catch (Throwable t) {
                try {
                    android.widget.Toast.makeText(MainActivity.this, "无法打开系统浏览器，请手动在浏览器访问该链接",
                            android.widget.Toast.LENGTH_LONG).show();
                } catch (Throwable ignored) {}
            }
        });
    }
}

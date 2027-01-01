package com.modelboard.board.app;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.KeyEvent;
import android.view.Window;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

/**
 * ModelBoard 手机端壳容器：
 * - AssetHttpServer 在 127.0.0.1:8399 提供本地页面（secure context，允许 getUserMedia 扫码）
 * - WebView 加载 http://127.0.0.1:8399/，页面内连接电脑端桥接服务
 * - 摄像头权限请求透传给 WebView（getUserMedia），外部链接交给系统处理
 * 注意：全部使用命名内部类（规避 d8 对某些匿名类 InnerClasses 属性的已知崩溃）。
 */
public class MainActivity extends Activity {

    private WebView webView;
    private AssetHttpServer assetServer;
    private PermissionRequest pendingPermissionRequest;

    private static final int REQ_CAMERA_PERMISSION = 4001;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        Window w = getWindow();
        w.setStatusBarColor(0xFF0B1020);

        webView = new WebView(this);
        setContentView(webView);

        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        webView.setBackgroundColor(0xFF0B1020);

        webView.setWebViewClient(new LocalWebViewClient());
        webView.setWebChromeClient(new LocalWebChromeClient());

        assetServer = new AssetHttpServer(this, 8399);
        try {
            assetServer.start();
        } catch (Throwable ignored) { }

        if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState);
        } else {
            webView.loadUrl("http://127.0.0.1:8399/index.html");
        }
    }

    /** 外部链接交给系统浏览器；本地资源留在壳内。 */
    private class LocalWebViewClient extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            String scheme = uri.getScheme() == null ? "" : uri.getScheme();
            if ("http".equals(scheme) && "127.0.0.1".equals(uri.getHost())) return false;
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, uri));
            } catch (Throwable ignored) { }
            return true;
        }
    }

    /** getUserMedia（扫码摄像头）权限透传到系统权限弹窗。 */
    private class LocalWebChromeClient extends WebChromeClient {
        @Override
        public void onPermissionRequest(final PermissionRequest request) {
            runOnUiThread(new PermissionDispatch(request));
        }
    }

    /** 权限请求分发（命名内部类替代匿名 Runnable）。 */
    private class PermissionDispatch implements Runnable {
        private final PermissionRequest request;
        PermissionDispatch(PermissionRequest request) { this.request = request; }
        @Override
        public void run() {
            for (String r : request.getResources()) {
                if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(r)) {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M
                            && checkSelfPermission(android.Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
                        pendingPermissionRequest = request;
                        requestPermissions(new String[]{android.Manifest.permission.CAMERA}, REQ_CAMERA_PERMISSION);
                    } else {
                        request.grant(request.getResources());
                    }
                    return;
                }
            }
            request.deny();
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_CAMERA_PERMISSION && pendingPermissionRequest != null) {
            if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
                pendingPermissionRequest.grant(pendingPermissionRequest.getResources());
            } else {
                pendingPermissionRequest.deny();
            }
            pendingPermissionRequest = null;
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        webView.saveState(outState);
    }

    @Override
    protected void onDestroy() {
        if (assetServer != null) assetServer.stop();
        if (webView != null) webView.destroy();
        super.onDestroy();
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK && webView != null && webView.canGoBack()
                && !String.valueOf(webView.getUrl()).endsWith("/index.html")) {
            webView.goBack();
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }
}

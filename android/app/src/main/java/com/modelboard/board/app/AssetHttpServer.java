package com.modelboard.board.app;

import android.content.Context;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

/**
 * 极简本地静态资源服务器：
 * 只绑定 127.0.0.1，只服务 assets/www/ 内的白名单静态文件，外网与同网设备均不可访问。
 * 用本地 http 而非 file://，使页面运行在 secure context（getUserMedia 扫码所必需）。
 */
public class AssetHttpServer {

    private final Context context;
    private final int port;
    private ServerSocket serverSocket;
    private Thread acceptThread;
    private volatile boolean running = false;

    private static final Map<String, String> MIME = new HashMap<>();

    static {
        MIME.put("html", "text/html; charset=utf-8");
        MIME.put("js", "application/javascript; charset=utf-8");
        MIME.put("mjs", "application/javascript; charset=utf-8");
        MIME.put("css", "text/css; charset=utf-8");
        MIME.put("json", "application/json; charset=utf-8");
        MIME.put("svg", "image/svg+xml");
        MIME.put("png", "image/png");
        MIME.put("jpg", "image/jpeg");
        MIME.put("jpeg", "image/jpeg");
        MIME.put("webp", "image/webp");
        MIME.put("ico", "image/x-icon");
        MIME.put("woff2", "font/woff2");
        MIME.put("ttf", "font/ttf");
    }

    public AssetHttpServer(Context context, int port) {
        this.context = context;
        this.port = port;
    }

    public synchronized void start() throws IOException {
        if (running) return;
        serverSocket = new ServerSocket(port, 16, java.net.InetAddress.getByName("127.0.0.1"));
        running = true;
        acceptThread = new Thread(this::acceptLoop, "mb-asset-server");
        acceptThread.setDaemon(true);
        acceptThread.start();
    }

    public synchronized void stop() {
        running = false;
        try { if (serverSocket != null) serverSocket.close(); } catch (IOException ignored) { }
        if (acceptThread != null) acceptThread.interrupt();
    }

    private void acceptLoop() {
        while (running) {
            try {
                Socket sock = serverSocket.accept();
                sock.setSoTimeout(5000);
                new Thread(() -> handle(sock), "mb-asset-conn").start();
            } catch (IOException e) {
                if (running) { /* accept 失败：短暂退避避免死循环刷日志 */ }
                try { Thread.sleep(50); } catch (InterruptedException ie) { break; }
            }
        }
    }

    private void handle(Socket sock) {
        try (Socket s = sock) {
            byte[] buf = new byte[8192];
            int n = s.getInputStream().read(buf);
            if (n <= 0) return;
            String req = new String(buf, 0, n, StandardCharsets.US_ASCII);
            String[] lines = req.split("\r\n");
            if (lines.length < 1 || !lines[0].startsWith("GET ")) {
                respond(s, 405, "text/plain", "Method Not Allowed".getBytes(StandardCharsets.US_ASCII));
                return;
            }
            String path = lines[0].substring(4, lines[0].lastIndexOf(" HTTP")).trim();
            int q = path.indexOf('?');
            if (q >= 0) path = path.substring(0, q);
            if (path.contains("..") || path.contains("\\")) {
                respond(s, 400, "text/plain", "Bad Request".getBytes(StandardCharsets.US_ASCII));
                return;
            }
            if (path.equals("/") || path.isEmpty()) path = "/index.html";

            String assetPath = "www" + path;
            String ext = "";
            int dot = path.lastIndexOf('.');
            if (dot >= 0) ext = path.substring(dot + 1).toLowerCase(Locale.US);
            String mime = MIME.getOrDefault(ext, "application/octet-stream");

            InputStream in;
            try {
                in = context.getAssets().open(assetPath);
            } catch (IOException e) {
                respond(s, 404, "text/plain; charset=utf-8", "Not Found".getBytes(StandardCharsets.US_ASCII));
                return;
            }
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] chunk = new byte[16384];
            int r;
            try { while ((r = in.read(chunk)) > 0) bos.write(chunk, 0, r); } finally { in.close(); }

            boolean isHtml = "html".equals(ext);
            String headers = "HTTP/1.1 200 OK\r\n"
                    + "Content-Type: " + mime + "\r\n"
                    + "Content-Length: " + bos.size() + "\r\n"
                    + "Cache-Control: no-cache\r\n"
                    // 本地页面 CSP：脚本与样式仅本源 + 内联，连接仅本源与局域网 http(s)
                    + "Content-Security-Policy: default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' http://127.0.0.1:* http://192.168.*:* http://10.*:* http://172.16.*:* ws: wss:; frame-ancestors 'none'; base-uri 'none'\r\n"
                    + (isHtml ? "X-Content-Type-Options: nosniff\r\n" : "")
                    + "Connection: close\r\n\r\n";
            OutputStream out = s.getOutputStream();
            out.write(headers.getBytes(StandardCharsets.US_ASCII));
            out.write(bos.toByteArray());
            out.flush();
        } catch (SocketTimeoutException ignored) {
        } catch (Throwable ignored) {
        }
    }

    private void respond(Socket s, int code, String mime, byte[] body) throws IOException {
        String headers = "HTTP/1.1 " + code + " \r\n"
                + "Content-Type: " + mime + "\r\n"
                + "Content-Length: " + body.length + "\r\n"
                + "Connection: close\r\n\r\n";
        OutputStream out = s.getOutputStream();
        out.write(headers.getBytes(StandardCharsets.US_ASCII));
        out.write(body);
        out.flush();
    }
}

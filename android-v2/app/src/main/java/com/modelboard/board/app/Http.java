package com.modelboard.board.app;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;

/** 轻量 HTTP 客户端：OkHttp 直连语义（无代理、跟随常规重定向可关闭），带超时与 Set-Cookie 采集。 */
public final class Http {
    public static final class Resp {
        public final int status;
        public final String body;
        public final boolean ok;
        public final List<String> setCookies;
        public final String location;

        Resp(int status, String body, List<String> setCookies) {
            this(status, body, setCookies, "");
        }

        Resp(int status, String body, List<String> setCookies, String location) {
            this.status = status;
            this.body = body;
            this.ok = status >= 200 && status < 300;
            this.setCookies = setCookies;
            this.location = location == null ? "" : location;
        }

        public JSONObject json() {
            try {
                String t = body == null ? "" : body.trim();
                if (t.isEmpty()) return null;
                if (t.charAt(0) != '{' && t.charAt(0) != '[') return null;
                return new JSONObject(t);
            } catch (Exception e) {
                return null;
            }
        }
    }

    public interface Progress { void onBody(long bytes); }

    public static Resp get(String url, Map<String, String> headers, int timeoutMs) {
        return call("GET", url, headers, null, timeoutMs, true);
    }

    public static Resp getNoRedirect(String url, Map<String, String> headers, int timeoutMs) {
        return call("GET", url, headers, null, timeoutMs, false);
    }

    public static Resp post(String url, Map<String, String> headers, String body, int timeoutMs) {
        return call("POST", url, headers, body, timeoutMs, true);
    }

    public static Resp postNoRedirect(String url, Map<String, String> headers, String body, int timeoutMs) {
        return call("POST", url, headers, body, timeoutMs, false);
    }

    private static Resp call(String method, String url, Map<String, String> headers,
                             String body, int timeoutMs, boolean followRedirects) {
        return callImpl(method, url, headers, body, timeoutMs, followRedirects);
    }

    /** 供 Provider 直连（保持 redirect 手动语义）。 */
    public static Resp callImpl(String method, String url, Map<String, String> headers,
                                String body, int timeoutMs, boolean followRedirects) {
        HttpURLConnection conn = null;
        try {
            URL u = new URL(url);
            conn = (HttpURLConnection) u.openConnection();
            // 禁用 HTTP 响应缓存：防止 releases/latest 等接口被系统或网络中间代理缓存返回旧版本数据
            conn.setUseCaches(false);
            conn.setInstanceFollowRedirects(followRedirects);
            conn.setConnectTimeout(Math.min(15000, timeoutMs));
            conn.setReadTimeout(timeoutMs);
            if (body != null) conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            if (headers != null) {
                for (Map.Entry<String, String> e : headers.entrySet()) {
                    if (e.getKey() == null || e.getValue() == null) continue;
                    conn.setRequestProperty(e.getKey(), e.getValue());
                }
            }
            if ("GET".equals(method)) {
                conn.setRequestProperty("Cache-Control", "no-cache");
                conn.setRequestProperty("Pragma", "no-cache");
            }
            if (body != null && !"GET".equals(method)) {
                conn.setRequestMethod(method);
                conn.setDoOutput(true);
                byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
                conn.setFixedLengthStreamingMode(bytes.length);
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(bytes);
                    os.flush();
                }
            } else {
                conn.setRequestMethod(method);
            }
            int status = conn.getResponseCode();
            // 大小写不敏感地收集 Set-Cookie（部分服务端返回 set-cookie 小写键）
            List<String> setCookies = null;
            Map<String, java.util.List<String>> fields = conn.getHeaderFields();
            if (fields != null) {
                for (Map.Entry<String, java.util.List<String>> fe : fields.entrySet()) {
                    if (fe.getKey() != null && "set-cookie".equalsIgnoreCase(fe.getKey()) && fe.getValue() != null) {
                        if (setCookies == null) setCookies = new java.util.ArrayList<>();
                        setCookies.addAll(fe.getValue());
                    }
                }
            }
            String location = "";
            try { location = conn.getHeaderField("Location"); } catch (Exception ignored) {}
            if (location == null) location = "";
            InputStream is = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
            String text = readAll(is);
            return new Resp(status, text, setCookies, location);
        } catch (Exception e) {
            return new Resp(-1, "ERR:" + e.getClass().getSimpleName() + ":" + e.getMessage(), null);
        } finally {
            if (conn != null) try { conn.disconnect(); } catch (Exception ignored) {}
        }
    }

    private static String readAll(InputStream is) {
        if (is == null) return "";
        StringBuilder sb = new StringBuilder();
        try (BufferedReader br = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8))) {
            char[] buf = new char[8192];
            int n;
            while ((n = br.read(buf)) != -1) {
                sb.append(buf, 0, n);
                if (sb.length() > 2_000_000) break; // 上限 2MB，防异常响应
            }
        } catch (Exception ignored) {}
        return sb.toString();
    }
}

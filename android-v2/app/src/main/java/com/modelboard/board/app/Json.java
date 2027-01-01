package com.modelboard.board.app;

import org.json.JSONArray;
import org.json.JSONObject;

/** 兼容层：PC 端 JS 的解包与数值/时间容错语义。 */
public final class Json {
    private Json() {}

    public static JSONObject obj(Object v) {
        return (v instanceof JSONObject) ? (JSONObject) v : null;
    }

    public static JSONArray arr(Object v) {
        return (v instanceof JSONArray) ? (JSONArray) v : null;
    }

    public static String str(Object v, String def) {
        if (v == null) return def;
        String s = String.valueOf(v).trim();
        return s.isEmpty() ? def : s;
    }

    public static String optStr(JSONObject o, String... keys) {
        for (String k : keys) {
            if (o == null || !o.has(k) || o.isNull(k)) continue;
            String s = String.valueOf(o.opt(k)).trim();
            if (!s.isEmpty() && !"null".equals(s)) return s;
        }
        return "";
    }

    /** meterNum：第一个可解析为有限数值的候选。 */
    public static Double num(Object... vals) {
        for (Object v : vals) {
            if (v == null) continue;
            if (v instanceof Number) {
                double d = ((Number) v).doubleValue();
                if (Double.isFinite(d)) return d;
                continue;
            }
            String s = String.valueOf(v).trim();
            if (s.isEmpty()) continue;
            try {
                double d = Double.parseDouble(s.replace(",", ""));
                if (Double.isFinite(d)) return d;
            } catch (NumberFormatException ignored) {}
        }
        return null;
    }

    public static double numOr(Object v, double def) {
        Double d = num(v);
        return d == null ? def : d;
    }

    /** JS 语义的真值（isValidBoolish + JSON true/false/0/1）。 */
    public static boolean truthy(Object v) {
        if (v == null) return false;
        if (v instanceof Boolean) return (Boolean) v;
        if (v instanceof Number) return ((Number) v).doubleValue() != 0;
        String s = String.valueOf(v).trim();
        return "true".equalsIgnoreCase(s) || "1".equals(s);
    }

    public static double round2(double n) {
        return Math.round(n * 100.0) / 100.0;
    }

    public static double round3(double n) {
        return Math.round(n * 1000.0) / 1000.0;
    }
}

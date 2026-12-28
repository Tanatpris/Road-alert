package com.tanatpris.roadalert;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Resolves road speed limit from OpenStreetMap (Overpass API) in the background,
 * matching the exact logic and road-type fallbacks of app.js.
 */
public final class OverpassClient {
    private static final String[] ENDPOINTS = new String[]{
            "https://overpass-api.de/api/interpreter",
            "https://overpass.kumi.systems/api/interpreter"
    };
    private static final String HIGHWAY_RE = "^(motorway|motorway_link|trunk|trunk_link|primary|primary_link|secondary|secondary_link|tertiary|tertiary_link|unclassified|residential|living_street|road)$";
    private static final Pattern SPEED_PATTERN = Pattern.compile("^(\\d+(?:\\.\\d+)?)\\s*(mph|km/h|kmh|kph)?");

    private static final Map<String, Integer> ESTIMATED_LIMITS = new HashMap<>();
    private static final Map<String, Integer> ZONE_LIMITS = new HashMap<>();

    static {
        ESTIMATED_LIMITS.put("motorway", 120);
        ESTIMATED_LIMITS.put("motorway_link", 80);
        ESTIMATED_LIMITS.put("trunk", 90);
        ESTIMATED_LIMITS.put("trunk_link", 60);
        ESTIMATED_LIMITS.put("primary", 90);
        ESTIMATED_LIMITS.put("primary_link", 60);
        ESTIMATED_LIMITS.put("secondary", 80);
        ESTIMATED_LIMITS.put("secondary_link", 60);
        ESTIMATED_LIMITS.put("tertiary", 80);
        ESTIMATED_LIMITS.put("tertiary_link", 60);
        ESTIMATED_LIMITS.put("unclassified", 60);
        ESTIMATED_LIMITS.put("road", 60);
        ESTIMATED_LIMITS.put("residential", 50);
        ESTIMATED_LIMITS.put("living_street", 30);

        ZONE_LIMITS.put("th:urban", 80);
        ZONE_LIMITS.put("th:rural", 90);
        ZONE_LIMITS.put("th:motorway", 120);
        ZONE_LIMITS.put("th:living_street", 30);
    }

    public static final class LimitResult {
        public final int value;
        public final String src; // "osm" or "est"

        public LimitResult(int value, String src) {
            this.value = value;
            this.src = src;
        }
    }

    public static LimitResult fetchLimit(double lat, double lon, Double heading) throws Exception {
        String query = String.format(Locale.US,
                "[out:json][timeout:8];way(around:30,%.6f,%.6f)[highway~\"%s\"];out tags geom;",
                lat, lon, HIGHWAY_RE);
        byte[] body = ("data=" + URLEncoder.encode(query, "UTF-8")).getBytes(StandardCharsets.UTF_8);

        for (String endpoint : ENDPOINTS) {
            HttpURLConnection conn = null;
            try {
                conn = (HttpURLConnection) new URL(endpoint).openConnection();
                conn.setRequestMethod("POST");
                conn.setConnectTimeout(8000);
                conn.setReadTimeout(10000);
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
                conn.setRequestProperty("User-Agent", "RoadAlert-Android/1.0");
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(body);
                }
                if (conn.getResponseCode() != 200) continue;

                StringBuilder sb = new StringBuilder();
                try (BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                    String line;
                    while ((line = br.readLine()) != null) sb.append(line);
                }
                JSONObject json = new JSONObject(sb.toString());
                JSONArray elements = json.optJSONArray("elements");
                return pickLimit(elements, lat, lon, heading);
            } catch (Exception ignored) {
                // try next Overpass mirror
            } finally {
                if (conn != null) conn.disconnect();
            }
        }
        throw new Exception("Overpass unavailable");
    }

    private static Integer parseMaxspeed(String raw) {
        if (raw == null || raw.isEmpty()) return null;
        String s = raw.trim().toLowerCase(Locale.US);
        if (ZONE_LIMITS.containsKey(s)) return ZONE_LIMITS.get(s);
        Matcher m = SPEED_PATTERN.matcher(s);
        if (!m.find()) return null;
        double v = Double.parseDouble(m.group(1));
        String unit = m.group(2);
        if ("mph".equals(unit)) v *= 1.609;
        int rounded = (int) Math.round(v);
        return (rounded >= 5 && rounded <= 200) ? rounded : null;
    }

    private static LimitResult pickLimit(JSONArray elements, double lat, double lon, Double heading) {
        if (elements == null || elements.length() == 0) return null;
        double kx = Math.cos(Math.toRadians(lat)) * 111320.0;
        double ky = 110540.0;
        double bestScore = Double.POSITIVE_INFINITY;
        JSONObject bestTags = null;

        for (int e = 0; e < elements.length(); e++) {
            JSONObject w = elements.optJSONObject(e);
            if (w == null || !"way".equals(w.optString("type"))) continue;
            JSONArray geom = w.optJSONArray("geometry");
            if (geom == null || geom.length() < 2) continue;

            double minD = Double.POSITIVE_INFINITY;
            Double segBearing = null;

            for (int i = 1; i < geom.length(); i++) {
                JSONObject p0 = geom.optJSONObject(i - 1);
                JSONObject p1 = geom.optJSONObject(i);
                if (p0 == null || p1 == null) continue;

                double ax = (p0.optDouble("lon") - lon) * kx;
                double ay = (p0.optDouble("lat") - lat) * ky;
                double bx = (p1.optDouble("lon") - lon) * kx;
                double by = (p1.optDouble("lat") - lat) * ky;
                double dx = bx - ax, dy = by - ay;
                double len2 = dx * dx + dy * dy;
                double t = len2 > 0 ? Math.max(0.0, Math.min(1.0, -(ax * dx + ay * dy) / len2)) : 0.0;
                double px = ax + t * dx, py = ay + t * dy;
                double d = Math.hypot(px, py);
                if (d < minD) {
                    minD = d;
                    segBearing = (Math.toDegrees(Math.atan2(dx, dy)) + 360.0) % 360.0;
                }
            }

            double score = minD;
            if (heading != null && segBearing != null) {
                double diff = Math.abs(heading - segBearing) % 180.0;
                diff = Math.min(diff, 180.0 - diff);
                if (diff > 40.0) score += 20.0;
            }
            if (score < bestScore) {
                bestScore = score;
                bestTags = w.optJSONObject("tags");
            }
        }

        if (bestTags == null) return null;
        Integer v = parseMaxspeed(bestTags.optString("maxspeed", null));
        if (v == null) {
            Integer f = parseMaxspeed(bestTags.optString("maxspeed:forward", null));
            Integer b = parseMaxspeed(bestTags.optString("maxspeed:backward", null));
            if (f != null && b != null) v = Math.min(f, b);
            else v = (f != null) ? f : b;
        }
        if (v != null) return new LimitResult(v, "osm");
        Integer est = ESTIMATED_LIMITS.get(bestTags.optString("highway", ""));
        return est != null ? new LimitResult(est, "est") : null;
    }
}

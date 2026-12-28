package com.tanatpris.roadalert;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.graphics.drawable.Icon;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;

import org.json.JSONObject;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Foreground Location Service that keeps GPS speed tracking, OpenStreetMap speed-limit lookup,
 * and two-stage audio alerts running 100% reliably while Google Maps is fullscreen or screen is locked.
 */
public final class SpeedForegroundService extends Service implements LocationListener {
    public static final String ACTION_START = "com.tanatpris.roadalert.ACTION_START";
    public static final String ACTION_STOP = "com.tanatpris.roadalert.ACTION_STOP";
    public static final String ACTION_CONFIG = "com.tanatpris.roadalert.ACTION_CONFIG";
    public static final String EXTRA_CONFIG_JSON = "config_json";

    private static final String CHANNEL_ID = "road_alert_driving";
    private static final int NOTIF_ID = 1001;

    private static final int OVER_RESET_MARGIN = 4;
    private static final int WARN_RESET_EXTRA = 3;
    private static final int VISUAL_HYST = 2;
    private static final long OVER_COOLDOWN_MS = 12000L;
    private static final long MIN_REALERT_MS = 5000L;
    private static final long GPS_TIMEOUT_MS = 6000L;
    private static final float GPS_WEAK_ACCURACY_M = 30.0f;
    private static final double MIN_MOVING_KMH = 3.0;
    private static final double SPEED_SMOOTH = 0.6;
    private static final int SIM_DEFAULT_LIMIT = 90;

    public interface Listener {
        void onServiceState(JSONObject state);
        void onServiceStopped();
    }

    private static volatile Listener listener;
    private static volatile boolean running = false;
    private static volatile SpeedForegroundService instance;

    public static void setListener(Listener l) {
        listener = l;
        SpeedForegroundService svc = instance;
        if (l != null && svc != null && running) {
            svc.emitState();
        }
    }

    public static boolean isRunning() {
        return running;
    }

    public static void playClickIfActive() {
        SpeedForegroundService svc = instance;
        if (svc != null && !svc.muted && svc.tonePlayer != null) {
            svc.tonePlayer.playClick();
        }
    }

    private final Handler handler = new Handler(Looper.getMainLooper());
    private final ExecutorService osmExecutor = Executors.newSingleThreadExecutor();

    private LocationManager locationManager;
    private NotificationManager notifManager;
    private PowerManager.WakeLock wakeLock;
    private TonePlayer tonePlayer;

    // User configuration synced from UI
    private String limitMode = "auto";
    private Integer manualLimit = null;
    private int warnMargin = 5;
    private boolean muted = false;
    private boolean sim = false;
    private int simSpeed = 0;

    // Live GPS & OSM state
    private Double smoothedSpeed = null;
    private Location lastFix = null;
    private long lastFixWallMs = 0L;
    private Float accuracy = null;
    private Double heading = null;

    private Integer autoLimit = null;
    private String autoSource = null;
    private OverpassClient.LimitResult pendingAuto = null;
    private boolean osmBusy = false;
    private long osmLastAt = 0L;
    private Double osmLat = null;
    private Double osmLon = null;

    // Alert state machine
    private String zone = "lost";
    private String alertLevel = "none";
    private long lastOverAt = -100000L;
    private String lastNotifSummary = "";

    private final Runnable watchdog = new Runnable() {
        @Override
        public void run() {
            if (!running) return;
            if (!sim && smoothedSpeed != null && (System.currentTimeMillis() - lastFixWallMs > GPS_TIMEOUT_MS)) {
                smoothedSpeed = null;
                lastFix = null;
            }
            stepAndNotify();
            handler.postDelayed(this, 1000L);
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        notifManager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        locationManager = (LocationManager) getSystemService(Context.LOCATION_SERVICE);
        tonePlayer = new TonePlayer(this);
        createChannel();

        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        if (pm != null) {
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "RoadAlert::SpeedLock");
            wakeLock.setReferenceCounted(false);
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : ACTION_START;
        if (ACTION_STOP.equals(action)) {
            stopForegroundServiceCleanly();
            return START_NOT_STICKY;
        }

        if (intent != null && intent.hasExtra(EXTRA_CONFIG_JSON)) {
            applyConfigJson(intent.getStringExtra(EXTRA_CONFIG_JSON));
        }

        if (!hasLocationPermission()) {
            stopForegroundServiceCleanly();
            return START_NOT_STICKY;
        }

        if (!running) {
            running = true;
            Notification notif = buildNotification("Road Alert · กำลังเริ่มจับความเร็ว", "แตะเพื่อเปิดหน้าปัด");
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION);
                } else {
                    startForeground(NOTIF_ID, notif);
                }
            } catch (Exception e) {
                stopForegroundServiceCleanly();
                return START_NOT_STICKY;
            }
            if (wakeLock != null && !wakeLock.isHeld()) {
                try { wakeLock.acquire(); } catch (Exception ignored) {}
            }
            startGpsUpdates();
            handler.removeCallbacks(watchdog);
            handler.post(watchdog);
        } else {
            stepAndNotify();
        }

        return START_STICKY;
    }

    private boolean hasLocationPermission() {
        return checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
                || checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    @SuppressWarnings("MissingPermission")
    private void startGpsUpdates() {
        if (locationManager == null || !hasLocationPermission()) return;
        try {
            if (locationManager.isProviderEnabled(LocationManager.GPS_PROVIDER)) {
                locationManager.requestLocationUpdates(LocationManager.GPS_PROVIDER, 800L, 0.0f, this, Looper.getMainLooper());
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && locationManager.isProviderEnabled(LocationManager.FUSED_PROVIDER)) {
                locationManager.requestLocationUpdates(LocationManager.FUSED_PROVIDER, 1000L, 0.0f, this, Looper.getMainLooper());
            }
        } catch (Exception ignored) {}
    }

    private void applyConfigJson(String raw) {
        if (raw == null || raw.isEmpty()) return;
        try {
            JSONObject o = new JSONObject(raw);
            String newMode = o.optString("limitMode", limitMode);
            Integer newManual = o.has("manualLimit") && !o.isNull("manualLimit") ? o.optInt("manualLimit") : null;
            boolean modeChanged = !newMode.equals(limitMode) ||
                    (newManual != null ? !newManual.equals(manualLimit) : manualLimit != null);

            limitMode = newMode;
            manualLimit = newManual;
            warnMargin = Math.max(0, Math.min(50, o.optInt("warnMargin", warnMargin)));
            muted = o.optBoolean("muted", muted);
            sim = o.optBoolean("sim", sim);
            simSpeed = Math.max(0, Math.min(240, o.optInt("simSpeed", simSpeed)));

            if (modeChanged) {
                alertLevel = "none";
                if ("auto".equals(limitMode) && lastFix != null) {
                    maybeQueryLimit(lastFix.getLatitude(), lastFix.getLongitude(), true);
                }
            }
        } catch (Exception ignored) {}
    }

    @Override
    public void onLocationChanged(Location loc) {
        if (loc == null) return;
        // Prefer real GPS fixes over coarse network fixes when both arrive
        if (!LocationManager.GPS_PROVIDER.equals(loc.getProvider())
                && lastFix != null
                && (System.currentTimeMillis() - lastFixWallMs < 2500L)
                && loc.getAccuracy() > 25.0f) {
            return;
        }

        Double kmh = null;
        if (loc.hasSpeed() && loc.getSpeed() >= 0.0f) {
            kmh = (double) loc.getSpeed() * 3.6;
        } else if (lastFix != null && loc.hasAccuracy() && loc.getAccuracy() <= GPS_WEAK_ACCURACY_M) {
            double dt = (loc.getTime() - lastFix.getTime()) / 1000.0;
            if (dt >= 0.5 && dt <= 10.0) {
                kmh = (lastFix.distanceTo(loc) / dt) * 3.6;
            }
        }

        if (kmh != null) {
            smoothedSpeed = (smoothedSpeed == null) ? kmh : (smoothedSpeed + SPEED_SMOOTH * (kmh - smoothedSpeed));
        }
        if (loc.hasBearing() && smoothedSpeed != null && smoothedSpeed > 5.0) {
            heading = (double) loc.getBearing();
        }

        lastFix = loc;
        lastFixWallMs = System.currentTimeMillis();
        accuracy = loc.hasAccuracy() ? loc.getAccuracy() : null;

        maybeQueryLimit(loc.getLatitude(), loc.getLongitude(), false);
        stepAndNotify();
    }

    @Override public void onStatusChanged(String provider, int status, Bundle extras) {}
    @Override public void onProviderEnabled(String provider) {}
    @Override public void onProviderDisabled(String provider) {}

    private Integer currentSpeedInt() {
        Double raw = sim ? Double.valueOf(simSpeed) : smoothedSpeed;
        if (raw == null) return null;
        return raw < MIN_MOVING_KMH ? 0 : (int) Math.round(raw);
    }

    private Integer currentLimitInt() {
        if (!"auto".equals(limitMode)) return manualLimit;
        if (autoLimit != null) return autoLimit;
        if (sim) return SIM_DEFAULT_LIMIT;
        return null;
    }

    private void stepAndNotify() {
        Integer v = currentSpeedInt();
        Integer limit = currentLimitInt();

        zone = computeZone(v, limit, zone, warnMargin);
        String sound = stepAlert(v, limit, System.currentTimeMillis(), warnMargin);
        if (!muted && tonePlayer != null && sound != null) {
            if ("chime".equals(sound)) tonePlayer.playChime();
            else if ("over".equals(sound)) tonePlayer.playOver(false);
            else if ("over-repeat".equals(sound)) tonePlayer.playOver(true);
        }

        updateNotificationIfChanged(v, limit);
        emitState();
    }

    private static String computeZone(Integer v, Integer limit, String prev, int wm) {
        if (v == null) return "lost";
        if (limit == null) return "normal";
        boolean wasOver = "over".equals(prev);
        boolean wasWarn = "warn".equals(prev) || wasOver;
        if (v > limit || (wasOver && v > limit - VISUAL_HYST)) return "over";
        if (wm > 0 && (v >= limit - wm || (wasWarn && v >= limit - wm - VISUAL_HYST))) return "warn";
        return "normal";
    }

    private String stepAlert(Integer v, Integer limit, long now, int wm) {
        if (v == null || limit == null) return null;
        int warnReset = wm > 0 ? Math.max(OVER_RESET_MARGIN + 1, wm + WARN_RESET_EXTRA) : OVER_RESET_MARGIN;

        if (v > limit) {
            if (!"over".equals(alertLevel)) {
                alertLevel = "over";
                if (now - lastOverAt >= MIN_REALERT_MS) {
                    lastOverAt = now;
                    return "over";
                }
                return null;
            }
            if (now - lastOverAt >= OVER_COOLDOWN_MS) {
                lastOverAt = now;
                return "over-repeat";
            }
            return null;
        }

        if ("over".equals(alertLevel)) {
            if (wm <= 0) {
                if (v <= limit - OVER_RESET_MARGIN) alertLevel = "none";
            } else if (v <= limit - warnReset) {
                alertLevel = "none";
            } else if (v <= limit - OVER_RESET_MARGIN) {
                alertLevel = "warned";
            }
            return null;
        }

        if (wm > 0 && v >= limit - wm) {
            if ("none".equals(alertLevel)) {
                alertLevel = "warned";
                return "chime";
            }
            return null;
        }

        if ("warned".equals(alertLevel) && (wm <= 0 || v <= limit - warnReset)) {
            alertLevel = "none";
        }
        return null;
    }

    private void maybeQueryLimit(final double lat, final double lon, boolean force) {
        if (!"auto".equals(limitMode) || osmBusy || osmExecutor.isShutdown()) return;
        long now = System.currentTimeMillis();
        if (!force) {
            if (now - osmLastAt < 10000L) return;
            if (osmLat != null && osmLon != null) {
                float[] dist = new float[1];
                Location.distanceBetween(lat, lon, osmLat, osmLon, dist);
                if (dist[0] < 120.0f && (now - osmLastAt < 60000L)) return;
            }
        }
        osmBusy = true;
        osmLastAt = now;
        final Double h = heading;

        osmExecutor.execute(() -> {
            try {
                final OverpassClient.LimitResult res = OverpassClient.fetchLimit(lat, lon, h);
                handler.post(() -> {
                    osmLat = lat;
                    osmLon = lon;
                    osmBusy = false;
                    if (res != null) {
                        boolean accept = (autoLimit == null)
                                || (res.value == autoLimit)
                                || (pendingAuto != null && pendingAuto.value == res.value);
                        if (accept) {
                            autoLimit = res.value;
                            autoSource = res.src;
                            pendingAuto = null;
                        } else {
                            pendingAuto = res;
                        }
                        stepAndNotify();
                    }
                });
            } catch (Exception ignored) {
                handler.post(() -> osmBusy = false);
            }
        });
    }

    private void emitState() {
        Listener l = listener;
        if (l == null) return;
        try {
            JSONObject o = new JSONObject();
            if (smoothedSpeed != null) o.put("speed", smoothedSpeed);
            else o.put("speed", JSONObject.NULL);
            if (accuracy != null) o.put("accuracy", (double) accuracy);
            else o.put("accuracy", JSONObject.NULL);
            if (autoLimit != null) {
                o.put("autoLimit", autoLimit);
                o.put("autoSource", autoSource != null ? autoSource : "osm");
            } else {
                o.put("autoLimit", JSONObject.NULL);
                o.put("autoSource", JSONObject.NULL);
            }
            o.put("running", running);
            l.onServiceState(o);
        } catch (Exception ignored) {}
    }

    private void updateNotificationIfChanged(Integer v, Integer limit) {
        String limStr = limit != null ? ("ลิมิต " + limit) : "ไม่มีข้อมูลลิมิต";
        String title;
        if (v == null) {
            title = "Road Alert · รอสัญญาณ GPS (" + limStr + ")";
        } else if ("over".equals(zone)) {
            title = "เกินกำหนด! " + v + " km/h (" + limStr + ")";
        } else if ("warn".equals(zone)) {
            title = "ใกล้ถึงลิมิต · " + v + " km/h (" + limStr + ")";
        } else {
            title = "ความเร็ว " + v + " km/h · " + limStr;
        }
        String sub = muted ? "ปิดเสียงเตือนอยู่ · แตะเพื่อเปิดแอป" : "ทำงานเบื้องหลังพร้อมเตือนเสียง · เปิดแผนที่ได้";
        String summary = title + "|" + sub;
        if (!summary.equals(lastNotifSummary) && notifManager != null) {
            lastNotifSummary = summary;
            notifManager.notify(NOTIF_ID, buildNotification(title, sub));
        }
    }

    private void createChannel() {
        if (notifManager == null) return;
        NotificationChannel ch = new NotificationChannel(
                CHANNEL_ID,
                "Road Alert Background Speed",
                NotificationManager.IMPORTANCE_LOW
        );
        ch.setDescription("แสดงความเร็วและสถานะการทำงานเบื้องหลังของ Road Alert");
        ch.setShowBadge(false);
        ch.enableVibration(false);
        ch.setSound(null, null);
        notifManager.createNotificationChannel(ch);
    }

    private Notification buildNotification(String title, String text) {
        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent openPi = PendingIntent.getActivity(
                this, 0, openIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        Intent stopIntent = new Intent(this, SpeedForegroundService.class);
        stopIntent.setAction(ACTION_STOP);
        PendingIntent stopPi = PendingIntent.getService(
                this, 1, stopIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        Notification.Action stopAction = new Notification.Action.Builder(
                Icon.createWithResource(this, R.drawable.ic_stat_speed), "หยุดทำงาน", stopPi
        ).build();

        return new Notification.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_speed)
                .setContentTitle(title)
                .setContentText(text)
                .setContentIntent(openPi)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setCategory(Notification.CATEGORY_NAVIGATION)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .addAction(stopAction)
                .build();
    }

    private void stopForegroundServiceCleanly() {
        running = false;
        handler.removeCallbacks(watchdog);
        if (locationManager != null) {
            try { locationManager.removeUpdates(this); } catch (Exception ignored) {}
        }
        if (wakeLock != null && wakeLock.isHeld()) {
            try { wakeLock.release(); } catch (Exception ignored) {}
        }
        try { stopForeground(STOP_FOREGROUND_REMOVE); } catch (Exception ignored) {}
        Listener l = listener;
        if (l != null) {
            l.onServiceStopped();
        }
        stopSelf();
    }

    @Override
    public void onDestroy() {
        running = false;
        instance = null;
        handler.removeCallbacks(watchdog);
        if (locationManager != null) {
            try { locationManager.removeUpdates(this); } catch (Exception ignored) {}
        }
        if (wakeLock != null && wakeLock.isHeld()) {
            try { wakeLock.release(); } catch (Exception ignored) {}
        }
        if (tonePlayer != null) {
            tonePlayer.shutdown();
        }
        osmExecutor.shutdownNow();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}

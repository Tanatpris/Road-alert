package com.tanatpris.roadalert;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.PictureInPictureParams;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.util.Rational;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/**
 * Hosts the glanceable Road Alert dashboard and bridges it to SpeedForegroundService
 * and native Android Picture-in-Picture (PiP) so alerts work 100% over Google Maps.
 */
public final class MainActivity extends Activity implements SpeedForegroundService.Listener {
    private static final int REQ_PERMISSIONS = 2001;

    private WebView webView;
    private String pendingStartConfig = null;

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        webView = new WebView(this);
        webView.setBackgroundColor(Color.BLACK);

        WebSettings ws = webView.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setAllowFileAccess(true);
        ws.setMediaPlaybackRequiresUserGesture(false);
        ws.setCacheMode(WebSettings.LOAD_DEFAULT);

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                if (SpeedForegroundService.isRunning()) {
                    SpeedForegroundService.setListener(MainActivity.this);
                }
            }
        });
        webView.addJavascriptInterface(new AndroidBridge(), "AndroidBridge");
        setContentView(webView);

        SpeedForegroundService.setListener(this);
        if (SpeedForegroundService.isRunning()) {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        }

        webView.loadUrl("file:///android_asset/www/index.html");
    }

    @Override
    protected void onResume() {
        super.onResume();
        SpeedForegroundService.setListener(this);
    }

    @Override
    protected void onDestroy() {
        SpeedForegroundService.setListener(null);
        if (webView != null) {
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    @Override
    public void onBackPressed() {
        if (SpeedForegroundService.isRunning()) {
            // While driving, pressing Back minimizes to background instead of killing the dashboard
            moveTaskToBack(true);
        } else {
            super.onBackPressed();
        }
    }

    @Override
    public void onPictureInPictureModeChanged(boolean isInPictureInPictureMode, Configuration newConfig) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig);
        evalJs("window.__onNativePip && window.__onNativePip(" + isInPictureInPictureMode + ")");
    }

    private boolean hasLocationPermission() {
        return checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
                || checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    private void requestDrivingPermissionsAndStart(String configJson) {
        pendingStartConfig = configJson;
        List<String> needed = new ArrayList<>();
        if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
            needed.add(Manifest.permission.ACCESS_FINE_LOCATION);
            needed.add(Manifest.permission.ACCESS_COARSE_LOCATION);
        }
        if (Build.VERSION.SDK_INT >= 33 &&
                checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            needed.add(Manifest.permission.POST_NOTIFICATIONS);
        }
        if (needed.isEmpty() || hasLocationPermission()) {
            if (!needed.isEmpty() && hasLocationPermission()) {
                // Location already granted; request notification permission non-blockingly and start right away
                requestPermissions(needed.toArray(new String[0]), REQ_PERMISSIONS);
            }
            launchService(configJson);
        } else {
            requestPermissions(needed.toArray(new String[0]), REQ_PERMISSIONS);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_PERMISSIONS) {
            if (hasLocationPermission()) {
                launchService(pendingStartConfig);
            } else {
                evalJs("window.__onNativeGpsDenied && window.__onNativeGpsDenied()");
            }
        }
    }

    private void launchService(String configJson) {
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        Intent i = new Intent(this, SpeedForegroundService.class);
        i.setAction(SpeedForegroundService.ACTION_START);
        if (configJson != null) {
            i.putExtra(SpeedForegroundService.EXTRA_CONFIG_JSON, configJson);
        }
        startForegroundService(i);
    }

    @Override
    public void onServiceState(final JSONObject state) {
        final String payload = state.toString();
        runOnUiThread(() -> evalJs("window.__onNativeState && window.__onNativeState(" + payload + ")"));
    }

    @Override
    public void onServiceStopped() {
        runOnUiThread(() -> {
            getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            evalJs("window.__onNativeStopped && window.__onNativeStopped()");
        });
    }

    private void evalJs(final String script) {
        if (webView != null) {
            webView.evaluateJavascript(script, null);
        }
    }

    public final class AndroidBridge {
        @JavascriptInterface
        public boolean isNative() {
            return true;
        }

        @JavascriptInterface
        public boolean isServiceRunning() {
            return SpeedForegroundService.isRunning();
        }

        @JavascriptInterface
        public void startDriving(final String configJson) {
            runOnUiThread(() -> requestDrivingPermissionsAndStart(configJson));
        }

        @JavascriptInterface
        public void stopDriving() {
            runOnUiThread(() -> {
                getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                Intent i = new Intent(MainActivity.this, SpeedForegroundService.class);
                i.setAction(SpeedForegroundService.ACTION_STOP);
                startService(i);
            });
        }

        @JavascriptInterface
        public void syncConfig(final String configJson) {
            runOnUiThread(() -> {
                if (!SpeedForegroundService.isRunning()) return;
                Intent i = new Intent(MainActivity.this, SpeedForegroundService.class);
                i.setAction(SpeedForegroundService.ACTION_CONFIG);
                i.putExtra(SpeedForegroundService.EXTRA_CONFIG_JSON, configJson);
                startService(i);
            });
        }

        @JavascriptInterface
        public void playClick() {
            SpeedForegroundService.playClickIfActive();
        }

        @JavascriptInterface
        public boolean togglePip() {
            runOnUiThread(() -> {
                try {
                    if (isInPictureInPictureMode()) return;
                    PictureInPictureParams params = new PictureInPictureParams.Builder()
                            .setAspectRatio(new Rational(19, 10))
                            .build();
                    enterPictureInPictureMode(params);
                } catch (Exception ignored) {}
            });
            return true;
        }
    }
}

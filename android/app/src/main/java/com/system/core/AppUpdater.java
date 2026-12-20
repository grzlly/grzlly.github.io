package com.system.core;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.util.Log;

import androidx.core.content.FileProvider;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * Automatic in-app updater using GitHub Releases latest/download/version.json + mentorlink-cam.apk.
 * Handles cross-domain GitHub redirects cleanly and installs via FileProvider without losing settings.
 */
public class AppUpdater {

    private static final String TAG = "AppUpdater";
    private static final String VERSION_JSON_URL =
            "https://github.com/grzlly/grzlly.github.io/releases/latest/download/version.json";
    private static final String DEFAULT_APK_URL =
            "https://github.com/grzlly/grzlly.github.io/releases/latest/download/mentorlink-cam.apk";

    public interface Callback {
        void onStatus(String statusText, boolean readyToInstall, File apkFile);
    }

    private static final Handler mainHandler = new Handler(Looper.getMainLooper());

    public static long getCurrentVersionCode(Context ctx) {
        try {
            PackageInfo pi = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                return pi.getLongVersionCode();
            }
            return pi.versionCode;
        } catch (Throwable t) {
            return 1;
        }
    }

    public static String getCurrentVersionName(Context ctx) {
        try {
            PackageInfo pi = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
            return pi.versionName != null ? pi.versionName : "1.0";
        } catch (Throwable t) {
            return "1.0";
        }
    }

    public static void checkAndAutoUpdate(Activity activity, Callback callback) {
        final Context appCtx = activity.getApplicationContext();
        final long currentCode = getCurrentVersionCode(appCtx);
        final String currentName = getCurrentVersionName(appCtx);

        postStatus(callback, "Проверка обновлений (v" + currentName + ")...", false, null);

        new Thread(() -> {
            try {
                String jsonStr = downloadTextFollowingRedirects(VERSION_JSON_URL);
                if (jsonStr == null || !jsonStr.trim().startsWith("{")) {
                    postStatus(callback, "Версия v" + currentName + " (актуальна)", false, null);
                    return;
                }
                JSONObject json = new JSONObject(jsonStr);
                long remoteCode = json.optLong("versionCode", 0);
                String remoteName = json.optString("versionName", String.valueOf(remoteCode));
                String apkUrl = json.optString("apkUrl", DEFAULT_APK_URL);

                if (remoteCode <= currentCode) {
                    postStatus(callback, "Версия v" + currentName + " актуальна ✓", false, null);
                    return;
                }

                postStatus(callback, "Найдено обновление v" + remoteName + " — скачивание...", false, null);

                File updatesDir = new File(appCtx.getCacheDir(), "updates");
                if (!updatesDir.exists()) updatesDir.mkdirs();
                File apkFile = new File(updatesDir, "mentorlink-cam.apk");

                boolean ok = downloadFileFollowingRedirects(apkUrl, apkFile, pct ->
                        postStatus(callback, "Загрузка v" + remoteName + ": " + pct + "%", false, null));

                if (!ok || !apkFile.exists() || apkFile.length() < 100_000) {
                    postStatus(callback, "Ошибка загрузки v" + remoteName, false, null);
                    return;
                }

                postStatus(callback, "Обновление v" + remoteName + " готово — установка...", true, apkFile);
                mainHandler.post(() -> triggerInstall(activity, apkFile, callback, remoteName));
            } catch (Throwable t) {
                Log.w(TAG, "Update check failed", t);
                postStatus(callback, "Версия v" + currentName, false, null);
            }
        }, "AppUpdater").start();
    }

    public static void triggerInstall(Activity activity, File apkFile, Callback callback, String remoteName) {
        if (activity == null || activity.isFinishing() || apkFile == null || !apkFile.exists()) return;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                    && !activity.getPackageManager().canRequestPackageInstalls()) {
                postStatus(callback, "Разрешите установку → нажмите «Установить v" + remoteName + "»", true, apkFile);
                Intent permIntent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + activity.getPackageName()));
                activity.startActivity(permIntent);
                return;
            }

            Uri contentUri = FileProvider.getUriForFile(
                    activity,
                    activity.getPackageName() + ".fileprovider",
                    apkFile
            );
            Intent installIntent = new Intent(Intent.ACTION_VIEW);
            installIntent.setDataAndType(contentUri, "application/vnd.android.package-archive");
            installIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            activity.startActivity(installIntent);
        } catch (Throwable t) {
            Log.e(TAG, "Install intent failed", t);
            postStatus(callback, "Не удалось открыть установщик: " + t.getMessage(), true, apkFile);
        }
    }

    private interface ProgressListener {
        void onProgress(int percent);
    }

    private static HttpURLConnection openFollowingRedirects(String urlStr) throws Exception {
        String currentUrl = urlStr;
        for (int i = 0; i < 6; i++) {
            HttpURLConnection conn = (HttpURLConnection) new URL(currentUrl).openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(20000);
            conn.setRequestProperty("User-Agent", "MentorLinkCam-Updater");
            int code = conn.getResponseCode();
            if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                String loc = conn.getHeaderField("Location");
                conn.disconnect();
                if (loc == null || loc.isEmpty()) throw new Exception("Empty redirect");
                currentUrl = new URL(new URL(currentUrl), loc).toString();
                continue;
            }
            return conn;
        }
        throw new Exception("Too many redirects");
    }

    private static String downloadTextFollowingRedirects(String urlStr) throws Exception {
        HttpURLConnection conn = openFollowingRedirects(urlStr);
        try {
            if (conn.getResponseCode() != 200) return null;
            BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = br.readLine()) != null) sb.append(line);
            br.close();
            return sb.toString();
        } finally {
            conn.disconnect();
        }
    }

    private static boolean downloadFileFollowingRedirects(String urlStr, File dest, ProgressListener pl) throws Exception {
        HttpURLConnection conn = openFollowingRedirects(urlStr);
        try {
            if (conn.getResponseCode() != 200) return false;
            long total = conn.getContentLengthLong();
            File tmp = new File(dest.getParentFile(), dest.getName() + ".part");
            try (InputStream in = conn.getInputStream();
                 FileOutputStream out = new FileOutputStream(tmp)) {
                byte[] buf = new byte[16384];
                long received = 0;
                int lastPct = -1;
                int n;
                while ((n = in.read(buf)) != -1) {
                    out.write(buf, 0, n);
                    received += n;
                    if (total > 0 && pl != null) {
                        int pct = (int) ((received * 100L) / total);
                        if (pct != lastPct && (pct % 5 == 0 || pct == 100)) {
                            lastPct = pct;
                            pl.onProgress(pct);
                        }
                    }
                }
            }
            if (dest.exists()) dest.delete();
            return tmp.renameTo(dest);
        } finally {
            conn.disconnect();
        }
    }

    private static void postStatus(Callback cb, String text, boolean ready, File file) {
        if (cb == null) return;
        mainHandler.post(() -> cb.onStatus(text, ready, file));
    }
}

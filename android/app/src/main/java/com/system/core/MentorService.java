package com.system.core;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.media.AudioAttributes;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Bundle;
import android.os.IBinder;
import android.os.PowerManager;
import android.provider.Settings;
import android.speech.tts.TextToSpeech;
import android.util.Log;

import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.Iterator;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class MentorService extends Service {

    private static final String TAG = "MentorService";
    private static final String CH_FG = "fg";
    private static final String CH_HINT = "hint";
    private static final int FG_ID = 1;

    public static final String ACTION_START = "com.system.core.ACTION_START";
    public static final String ACTION_STOP = "com.system.core.ACTION_STOP";
    public static final String ACTION_STATUS = "com.system.core.ACTION_STATUS";

    public static final String EXTRA_SOURCE = "source";
    public static final String EXTRA_MIC = "mic";
    public static final String EXTRA_TTS = "tts";

    public static final String EXTRA_CAMERA_STATUS = "cameraStatus";
    public static final String EXTRA_WEBRTC_STATUS = "webrtcStatus";
    public static final String EXTRA_AUDIO_STATUS = "audioStatus";
    public static final String EXTRA_RUNNING = "running";

    public static final String PREFS_NAME = "mentorlink_prefs";
    private static final String FIREBASE_URL = "https://mentorlink-school-default-rtdb.europe-west1.firebasedatabase.app";

    public static volatile boolean sIsRunning = false;
    public static volatile String sLastCameraStatus = "Остановлено";
    public static volatile String sLastWebRtcStatus = "Нет подключения";
    public static volatile String sLastAudioStatus = "Аудио: выкл";

    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;
    private WebRtcStreamer streamer;
    private TextToSpeech tts;
    private volatile boolean ttsReady = false;
    private volatile boolean ttsEnabled = true;

    private final ExecutorService httpPool = Executors.newFixedThreadPool(4);
    private volatile boolean isRunning = false;
    private volatile boolean userStopped = false;
    private int hintNotifCounter = 100;
    private static final String APP_VERSION = "2.17";
    private static final long HINT_MAX_AGE_MS = 60_000L;
    private String studentId;
    private volatile String activeMentorId;
    private volatile String activeOfferId = "";
    private volatile long activeSessionTs = 0L;
    private volatile boolean activeSessionAutoRecover = false;
    private volatile long sessionStartMs = 0L;
    private final Set<String> processedMsgIds = Collections.newSetFromMap(new ConcurrentHashMap<>());
    private final Set<String> spokenHintIds = Collections.newSetFromMap(new ConcurrentHashMap<>());

    @Override
    public void onCreate() {
        super.onCreate();
        studentId = buildStudentId();
        createChannels();
        acquireLocks();
        initTts();
    }

    @SuppressLint("HardwareIds")
    private String buildStudentId() {
        try {
            String aid = Settings.Secure.getString(getContentResolver(), Settings.Secure.ANDROID_ID);
            if (aid != null && aid.length() >= 6) {
                return "cam_" + aid.substring(0, 6);
            }
        } catch (Throwable ignore) {}
        return "cam_android";
    }

    private void initTts() {
        try {
            tts = new TextToSpeech(getApplicationContext(), status -> {
                if (status == TextToSpeech.SUCCESS && tts != null) {
                    int res = tts.setLanguage(new Locale("ru", "RU"));
                    ttsReady = (res != TextToSpeech.LANG_MISSING_DATA && res != TextToSpeech.LANG_NOT_SUPPORTED);
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                        tts.setAudioAttributes(new AudioAttributes.Builder()
                                .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                                .build());
                    }
                    tts.setSpeechRate(1.08f);
                }
            });
        } catch (Throwable t) {
            Log.w(TAG, "TTS init failed", t);
            reportTelemetry("error", "tts-init-failed", String.valueOf(t.getMessage()));
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            userStopped = true;
            stopEverythingAndSelf();
            return START_NOT_STICKY;
        }

        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        String sourceMode = prefs.getString(EXTRA_SOURCE, WebRtcStreamer.SOURCE_AUTO);
        boolean micEnabled = prefs.getBoolean(EXTRA_MIC, true);
        ttsEnabled = prefs.getBoolean(EXTRA_TTS, true);

        if (intent != null) {
            if (intent.hasExtra(EXTRA_SOURCE)) {
                sourceMode = intent.getStringExtra(EXTRA_SOURCE);
                prefs.edit().putString(EXTRA_SOURCE, sourceMode).apply();
            }
            if (intent.hasExtra(EXTRA_MIC)) {
                micEnabled = intent.getBooleanExtra(EXTRA_MIC, true);
                prefs.edit().putBoolean(EXTRA_MIC, micEnabled).apply();
            }
            if (intent.hasExtra(EXTRA_TTS)) {
                ttsEnabled = intent.getBooleanExtra(EXTRA_TTS, true);
                prefs.edit().putBoolean(EXTRA_TTS, ttsEnabled).apply();
            }
        }

        acquireLocks();
        startForegroundCompat(buildFgNotification("Запуск камеры и WebRTC..."));

        if (!isRunning) {
            userStopped = false;
            isRunning = true;
            sIsRunning = true;
            sessionStartMs = System.currentTimeMillis();
            processedMsgIds.clear();
            spokenHintIds.clear();
            final String finalSourceMode = sourceMode;
            final boolean finalMicEnabled = micEnabled;
            startStreamer(finalSourceMode, finalMicEnabled);
            new Thread(() -> {
                purgeStaleQueuesSync();
                reportTelemetry("info", "service-start", "source=" + finalSourceMode + " mic=" + finalMicEnabled + " tts=" + ttsEnabled);
                if (isRunning) {
                    startPresenceLoop();
                    startSignalingPollLoop();
                    startLegacyAndroidHintsLoop();
                }
            }, "StartupPurge").start();
        }
        return START_STICKY;
    }

    private void startForegroundCompat(Notification notification) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            int fgsType = ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
                    | ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                if (hasPerm(Manifest.permission.CAMERA)) {
                    fgsType |= ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA;
                }
                if (hasPerm(Manifest.permission.RECORD_AUDIO)) {
                    fgsType |= ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE;
                }
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                if (hasPerm(Manifest.permission.BLUETOOTH_CONNECT)) {
                    fgsType |= ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE;
                }
            }
            try {
                startForeground(FG_ID, notification, fgsType);
            } catch (SecurityException se) {
                Log.w(TAG, "Fallback to DATA_SYNC|MEDIA_PLAYBACK foreground type", se);
                startForeground(FG_ID, notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
                                | ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
            }
        } else {
            startForeground(FG_ID, notification);
        }
    }

    private boolean hasPerm(String perm) {
        return ContextCompat.checkSelfPermission(this, perm) == PackageManager.PERMISSION_GRANTED;
    }

    private void startStreamer(String sourceMode, boolean micEnabled) {
        streamer = new WebRtcStreamer(this, new WebRtcStreamer.Listener() {
            @Override
            public void onOfferCreated(String mentorId, String type, String sdp, boolean forceRelay) {
                final String offerIdSnapshot = activeOfferId;
                httpPool.execute(() -> {
                    try {
                        JSONObject data = new JSONObject();
                        data.put("type", type);
                        data.put("sdp", sdp);
                        data.put("forceRelay", forceRelay);
                        data.put("offerId", offerIdSnapshot);

                        JSONObject payload = new JSONObject();
                        payload.put("type", "webrtc-offer");
                        payload.put("studentId", studentId);
                        payload.put("data", data);
                        payload.put("timestamp", System.currentTimeMillis());

                        httpJson("POST", FIREBASE_URL + "/messages/to_mentor/" + mentorId + ".json", payload.toString());
                    } catch (Throwable t) {
                        Log.e(TAG, "Failed to send offer", t);
                        reportTelemetry("error", "offer-send-failed", String.valueOf(t.getMessage()));
                    }
                });
            }

            @Override
            public void onIceCandidate(String mentorId, String candidate, String sdpMid, int sdpMLineIndex) {
                final String offerIdSnapshot = activeOfferId;
                httpPool.execute(() -> {
                    try {
                        JSONObject data = new JSONObject();
                        data.put("candidate", candidate);
                        data.put("sdpMid", sdpMid);
                        data.put("sdpMLineIndex", sdpMLineIndex);
                        data.put("offerId", offerIdSnapshot);

                        JSONObject payload = new JSONObject();
                        payload.put("type", "webrtc-ice-candidate");
                        payload.put("studentId", studentId);
                        payload.put("data", data);
                        payload.put("timestamp", System.currentTimeMillis());

                        httpJson("POST", FIREBASE_URL + "/messages/to_mentor/" + mentorId + ".json", payload.toString());
                    } catch (Throwable t) {
                        Log.e(TAG, "Failed to send ICE candidate", t);
                        reportTelemetry("warn", "ice-send-failed", String.valueOf(t.getMessage()));
                    }
                });
            }

            @Override
            public void onFallbackFrame(String dataUri, int width, int height) {
                try {
                    JSONObject payload = new JSONObject();
                    payload.put("img", dataUri);
                    payload.put("w", width);
                    payload.put("h", height);
                    payload.put("ts", System.currentTimeMillis());

                    httpJson("PUT", FIREBASE_URL + "/messages/frames/" + studentId + ".json", payload.toString());
                } catch (Throwable t) {
                    Log.e(TAG, "Failed to upload fallback frame", t);
                    reportTelemetry("error", "fallback-upload-failed", String.valueOf(t.getMessage()));
                }
            }

            @Override
            public void onStatusChanged(String cameraStatus, String webrtcStatus, String audioStatus) {
                String prevCam = sLastCameraStatus;
                String prevRtc = sLastWebRtcStatus;
                sLastCameraStatus = cameraStatus;
                sLastWebRtcStatus = webrtcStatus;
                sLastAudioStatus = audioStatus;
                updateFgNotification(cameraStatus + " • " + webrtcStatus);
                broadcastStatus();
                if (webrtcStatus != null && !webrtcStatus.equals(prevRtc)) {
                    String low = webrtcStatus.toLowerCase(Locale.ROOT);
                    if (low.contains("сбой") || low.contains("ошиб")) {
                        reportTelemetry("error", "android-webrtc", webrtcStatus);
                    } else if (low.contains("подключ")) {
                        reportTelemetry("info", "android-webrtc", webrtcStatus);
                    }
                }
                if (cameraStatus != null && !cameraStatus.equals(prevCam)) {
                    String low = cameraStatus.toLowerCase(Locale.ROOT);
                    if (low.contains("ошиб") || low.contains("сбой") || low.contains("нет камеры") || low.contains("0 кадров")) {
                        reportTelemetry("error", "android-camera", cameraStatus);
                    } else if (!low.contains("fps)") && (low.contains("usb") || low.contains("камера телефона"))) {
                        reportTelemetry("info", "android-camera", cameraStatus);
                    }
                }
            }

            @Override
            public void onTelemetryEvent(String level, String event, String detail) {
                reportTelemetry(level, event, detail);
            }

            @Override
            public void onIceRecoveryNeeded(String mentorId, boolean nextForceRelay) {
                if (!isRunning || streamer == null || mentorId == null) return;
                long now = System.currentTimeMillis();
                activeMentorId = mentorId;
                activeOfferId = "off_" + now + "_" + (int) (Math.random() * 10000);
                // Do NOT refresh activeSessionTs here: a reloaded/new live tab must immediately take over
                activeSessionAutoRecover = true;
                reportTelemetry("info", "ice-auto-recover", "mentor=" + mentorId + " relay=" + nextForceRelay);
                streamer.createOfferForMentor(mentorId, nextForceRelay, true);
            }
        });
        streamer.start(sourceMode, micEnabled);
    }

    private void startPresenceLoop() {
        new Thread(() -> {
            while (isRunning) {
                try {
                    JSONObject presence = new JSONObject();
                    presence.put("isOnline", true);
                    presence.put("kind", "camera");
                    presence.put("lastSeen", System.currentTimeMillis());
                    presence.put("device", Build.MODEL);
                    presence.put("camStatus", sLastCameraStatus);
                    presence.put("rtcStatus", sLastWebRtcStatus);
                    httpJson("PUT", FIREBASE_URL + "/students/" + studentId + ".json", presence.toString());
                } catch (Throwable t) {
                    Log.w(TAG, "Presence update failed", t);
                }
                sleepQuietly(10000);
            }
        }, "PresenceLoop").start();
    }

    private void startSignalingPollLoop() {
        new Thread(() -> {
            while (isRunning) {
                try {
                    String jsonString = httpGet(FIREBASE_URL + "/messages/to_student/" + studentId + ".json");
                    if (jsonString != null && !jsonString.equals("null") && jsonString.startsWith("{")) {
                        JSONObject root = new JSONObject(jsonString);
                        Iterator<String> keys = root.keys();
                        JSONObject latestRequestView = null;
                        long latestRequestViewTs = -1L;
                        while (keys.hasNext()) {
                            String msgId = keys.next();
                            if (!processedMsgIds.add("s:" + msgId)) continue;
                            JSONObject msg = root.optJSONObject(msgId);
                            deleteUrlSync(FIREBASE_URL + "/messages/to_student/" + studentId + "/" + msgId + ".json");
                            if (msg == null) continue;
                            if ("mentor-request-view".equals(msg.optString("type", ""))) {
                                String mId = msg.optString("mentorId", "");
                                int proto = msg.optInt("proto", 1);
                                if (proto < 2 || !mId.startsWith("cam_mentor_")) {
                                    continue;
                                }
                                long ts = msg.optLong("timestamp", 0L);
                                if (latestRequestView == null || ts >= latestRequestViewTs) {
                                    latestRequestView = msg;
                                    latestRequestViewTs = ts;
                                }
                            } else {
                                handleStudentSignal(msg);
                            }
                        }
                        if (latestRequestView != null) {
                            handleStudentSignal(latestRequestView);
                        }
                        if (processedMsgIds.size() > 500) processedMsgIds.clear();
                    }
                } catch (Throwable t) {
                    Log.w(TAG, "Signaling poll error", t);
                    reportTelemetry("warn", "signaling-poll-error", String.valueOf(t.getMessage()));
                }
                sleepQuietly(350);
            }
        }, "SignalingPoll").start();
    }

    private void handleStudentSignal(JSONObject msg) {
        String type = msg.optString("type", "");
        String msgMentorId = msg.optString("mentorId", "");
        int proto = msg.optInt("proto", 1);

        if ("mentor-request-view".equals(type)) {
            if (proto < 2 || !msgMentorId.startsWith("cam_mentor_")) {
                return;
            }
            boolean forceRelay = msg.optBoolean("forceRelay", false);
            boolean iceRestart = msg.optBoolean("iceRestart", false);
            boolean manualReconnect = msg.optBoolean("manualReconnect", false);
            long now = System.currentTimeMillis();

            if (!manualReconnect && activeMentorId != null && !activeMentorId.equals(msgMentorId)) {
                boolean connected = (streamer != null && streamer.isConnected());
                boolean negotiating = !activeSessionAutoRecover && (now - activeSessionTs) < 15_000L;
                if (connected || negotiating) {
                    Log.i(TAG, "Ignoring request-view from other tab " + msgMentorId + " (active=" + activeMentorId + ")");
                    return;
                }
            }
            if (streamer != null) {
                activeMentorId = msgMentorId;
                activeOfferId = "off_" + now + "_" + (int) (Math.random() * 10000);
                activeSessionTs = now;
                activeSessionAutoRecover = false;
                reportTelemetry("info", "offer-start", "mentor=" + msgMentorId + " relay=" + forceRelay);
                streamer.createOfferForMentor(msgMentorId, forceRelay, iceRestart);
            }
        } else if ("webrtc-answer".equals(type)) {
            if (proto < 2 || activeMentorId == null || !activeMentorId.equals(msgMentorId)) {
                return;
            }
            JSONObject data = msg.optJSONObject("data");
            if (data != null && streamer != null) {
                String offerId = msg.optString("offerId", data.optString("offerId", ""));
                if (!offerId.isEmpty() && !activeOfferId.isEmpty() && !offerId.equals(activeOfferId)) {
                    Log.i(TAG, "Ignoring stale answer for offerId=" + offerId + " (active=" + activeOfferId + ")");
                    return;
                }
                activeSessionTs = System.currentTimeMillis();
                activeSessionAutoRecover = false;
                streamer.handleRemoteAnswer(data.optString("type", "answer"), data.optString("sdp", ""));
            }
        } else if ("webrtc-ice-candidate".equals(type)) {
            if (proto < 2 || activeMentorId == null || !activeMentorId.equals(msgMentorId)) {
                return;
            }
            JSONObject data = msg.optJSONObject("data");
            if (data != null && streamer != null) {
                String offerId = msg.optString("offerId", data.optString("offerId", ""));
                if (!offerId.isEmpty() && !activeOfferId.isEmpty() && !offerId.equals(activeOfferId)) {
                    return;
                }
                streamer.handleRemoteIceCandidate(
                        data.optString("candidate", ""),
                        data.optString("sdpMid", ""),
                        data.optInt("sdpMLineIndex", 0)
                );
            }
        } else if ("start-fallback-frames".equals(type)) {
            if (proto < 2 || activeMentorId == null || !activeMentorId.equals(msgMentorId)) return;
            if (streamer != null) streamer.setFallbackEnabled(true);
        } else if ("stop-fallback-frames".equals(type)) {
            if (proto < 2 || activeMentorId == null || !activeMentorId.equals(msgMentorId)) return;
            if (streamer != null) streamer.setFallbackEnabled(false);
        } else if ("new-hint".equals(type)) {
            JSONObject data = msg.optJSONObject("data");
            if (data != null) {
                long ts = Math.max(msg.optLong("timestamp", 0L), data.optLong("timestamp", 0L));
                if (!isHintFresh(ts)) {
                    Log.i(TAG, "Skipping stale hint (ts=" + ts + ")");
                    return;
                }
                String text = data.optString("text", "");
                String idStr = data.optString("id", "");
                String dedupKey = idStr.isEmpty() ? (ts + ":" + text) : idStr;
                if (!text.isEmpty() && spokenHintIds.add(dedupKey)) {
                    if (spokenHintIds.size() > 200) spokenHintIds.clear();
                    int notifId = idStr.isEmpty() ? hintNotifCounter++ : Math.abs(idStr.hashCode());
                    showHintNotification(text, notifId);
                    speakHint(text);
                    sendHintAck(idStr);
                }
            }
        } else if ("delete-hint".equals(type)) {
            String idStr = msg.optString("data", "");
            if (!idStr.isEmpty()) {
                NotificationManagerCompat.from(this).cancel(Math.abs(idStr.hashCode()));
            }
        } else if ("set-usb-mode".equals(type)) {
            if (proto < 2 || streamer == null) return;
            if (activeMentorId != null && !activeMentorId.equals(msgMentorId)) return;
            JSONObject data = msg.optJSONObject("data");
            if (data != null) {
                int reqW = data.optInt("w", 0);
                int reqH = data.optInt("h", 0);
                boolean mjpeg = data.optBoolean("mjpeg", false);
                if (reqW > 0 && reqH > 0) {
                    streamer.switchUvcMode(reqW, reqH, mjpeg);
                }
            }
        } else if ("set-uvc-ctrl".equals(type)) {
            if (proto < 2 || streamer == null) return;
            if (activeMentorId != null && !activeMentorId.equals(msgMentorId)) return;
            JSONObject data = msg.optJSONObject("data");
            if (data != null) {
                streamer.applyUvcControlCommand(data);
            }
        } else if ("force-redirect".equals(type)) {
            if (proto < 2 || (activeMentorId != null && !activeMentorId.equals(msgMentorId))) return;
            activeMentorId = null;
            activeOfferId = "";
            if (streamer != null) {
                streamer.setFallbackEnabled(false);
                streamer.closePeerConnection();
            }
        }
    }

    private void sendHintAck(String hintId) {
        if (activeMentorId == null || activeMentorId.isEmpty()) return;
        httpPool.execute(() -> {
            try {
                JSONObject payload = new JSONObject();
                payload.put("type", "hint-acknowledged");
                payload.put("studentId", studentId);
                payload.put("data", hintId);
                payload.put("timestamp", System.currentTimeMillis());
                httpJson("POST", FIREBASE_URL + "/messages/to_mentor/" + activeMentorId + ".json", payload.toString());
            } catch (Throwable ignore) {}
        });
    }

    private void startLegacyAndroidHintsLoop() {
        new Thread(() -> {
            while (isRunning) {
                try {
                    String jsonString = httpGet(FIREBASE_URL + "/messages/to_android.json");
                    if (jsonString != null && !jsonString.equals("null") && jsonString.startsWith("{")) {
                        JSONObject root = new JSONObject(jsonString);
                        Iterator<String> keys = root.keys();
                        while (keys.hasNext()) {
                            String msgId = keys.next();
                            if (!processedMsgIds.add("a:" + msgId)) continue;
                            JSONObject msg = root.optJSONObject(msgId);
                            deleteUrlSync(FIREBASE_URL + "/messages/to_android/" + msgId + ".json");
                            if (msg == null) continue;
                            String type = msg.optString("type");
                            if ("new-hint".equals(type)) {
                                JSONObject data = msg.optJSONObject("data");
                                if (data != null) {
                                    long ts = Math.max(msg.optLong("timestamp", 0L), data.optLong("timestamp", 0L));
                                    if (!isHintFresh(ts)) continue;
                                    String text = data.optString("text", "");
                                    String idStr = data.optString("id", "");
                                    String dedupKey = idStr.isEmpty() ? (ts + ":" + text) : idStr;
                                    if (!text.isEmpty() && spokenHintIds.add(dedupKey)) {
                                        int notifId = idStr.isEmpty() ? hintNotifCounter++ : Math.abs(idStr.hashCode());
                                        showHintNotification(text, notifId);
                                        speakHint(text);
                                    }
                                }
                            } else if ("delete-hint".equals(type)) {
                                String idStr = msg.optString("data", "");
                                if (!idStr.isEmpty()) {
                                    NotificationManagerCompat.from(this).cancel(Math.abs(idStr.hashCode()));
                                }
                            }
                        }
                    }
                } catch (Throwable ignore) {}
                sleepQuietly(2500);
            }
        }, "LegacyHintsLoop").start();
    }

    private void speakHint(String text) {
        if (!ttsEnabled || !ttsReady || tts == null || text == null || text.trim().isEmpty()) return;
        try {
            if (streamer != null) {
                streamer.ensureAudioRoutingAlive();
            }
            Bundle params = new Bundle();
            params.putFloat(TextToSpeech.Engine.KEY_PARAM_VOLUME, 1.0f);
            tts.speak(text, TextToSpeech.QUEUE_ADD, params, "hint_" + System.currentTimeMillis());
        } catch (Throwable t) {
            Log.w(TAG, "TTS speak failed", t);
            reportTelemetry("error", "tts-speak-failed", String.valueOf(t.getMessage()));
        }
    }

    private void showHintNotification(String text, int notifId) {
        try {
            NotificationCompat.Builder builder = new NotificationCompat.Builder(this, CH_HINT)
                    .setSmallIcon(android.R.drawable.ic_dialog_info)
                    .setContentTitle("Подсказка")
                    .setContentText(text)
                    .setStyle(new NotificationCompat.BigTextStyle().bigText(text))
                    .setPriority(NotificationCompat.PRIORITY_HIGH)
                    .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                    .setAutoCancel(true)
                    .setVibrate(new long[]{0, 300, 150, 300});

            NotificationManagerCompat.from(this).notify(notifId, builder.build());
        } catch (SecurityException e) {
            Log.w(TAG, "No notification permission");
        }
    }

    private void createChannels() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm == null) return;

            NotificationChannel fg = new NotificationChannel(CH_FG, "Трансляция камеры", NotificationManager.IMPORTANCE_LOW);
            fg.setShowBadge(false);
            nm.createNotificationChannel(fg);

            NotificationChannel hint = new NotificationChannel(CH_HINT, "Подсказки", NotificationManager.IMPORTANCE_HIGH);
            hint.enableVibration(true);
            hint.setVibrationPattern(new long[]{0, 300, 150, 300});
            nm.createNotificationChannel(hint);
        }
    }

    private Notification buildFgNotification(String text) {
        return new NotificationCompat.Builder(this, CH_FG)
                .setSmallIcon(android.R.drawable.stat_notify_sync_noanim)
                .setContentTitle("MentorLink Cam (" + studentId + ")")
                .setContentText(text)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setSilent(true)
                .setOngoing(true)
                .build();
    }

    private void updateFgNotification(String text) {
        try {
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm != null && isRunning) {
                nm.notify(FG_ID, buildFgNotification(text));
            }
        } catch (Throwable ignore) {}
    }

    private void broadcastStatus() {
        Intent i = new Intent(ACTION_STATUS);
        i.setPackage(getPackageName());
        i.putExtra(EXTRA_RUNNING, isRunning);
        i.putExtra(EXTRA_CAMERA_STATUS, sLastCameraStatus);
        i.putExtra(EXTRA_WEBRTC_STATUS, sLastWebRtcStatus);
        i.putExtra(EXTRA_AUDIO_STATUS, sLastAudioStatus);
        sendBroadcast(i);
    }

    private void acquireLocks() {
        try {
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            if (pm != null && (wakeLock == null || !wakeLock.isHeld())) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "mentorlink::cam_wakelock");
                wakeLock.setReferenceCounted(false);
                wakeLock.acquire();
            }
        } catch (Throwable ignore) {}

        try {
            WifiManager wm = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wm != null && (wifiLock == null || !wifiLock.isHeld())) {
                int mode = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q)
                        ? WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                        : WifiManager.WIFI_MODE_FULL_HIGH_PERF;
                wifiLock = wm.createWifiLock(mode, "mentorlink::wifi_lock");
                wifiLock.setReferenceCounted(false);
                wifiLock.acquire();
            }
        } catch (Throwable ignore) {}
    }

    private void releaseLocks() {
        if (wakeLock != null && wakeLock.isHeld()) {
            try { wakeLock.release(); } catch (Throwable ignore) {}
        }
        if (wifiLock != null && wifiLock.isHeld()) {
            try { wifiLock.release(); } catch (Throwable ignore) {}
        }
    }

    private void stopEverythingAndSelf() {
        isRunning = false;
        sIsRunning = false;
        sLastCameraStatus = "Остановлено";
        sLastWebRtcStatus = "Нет подключения";
        sLastAudioStatus = "Аудио: выкл";
        broadcastStatus();

        if (streamer != null) {
            streamer.release();
            streamer = null;
        }
        reportTelemetry("info", "service-stop", "userStopped=" + userStopped);
        deleteUrlAsync(FIREBASE_URL + "/students/" + studentId + ".json");
        deleteUrlAsync(FIREBASE_URL + "/messages/frames/" + studentId + ".json");
        deleteUrlAsync(FIREBASE_URL + "/messages/to_student/" + studentId + ".json");
        deleteUrlAsync(FIREBASE_URL + "/messages/to_android.json");
        releaseLocks();

        stopForeground(true);
        stopSelf();
    }

    @Override
    public void onDestroy() {
        isRunning = false;
        sIsRunning = false;

        if (streamer != null) {
            streamer.release();
            streamer = null;
        }
        if (tts != null) {
            try {
                tts.stop();
                tts.shutdown();
            } catch (Throwable ignore) {}
            tts = null;
        }
        releaseLocks();
        deleteUrlAsync(FIREBASE_URL + "/students/" + studentId + ".json");
        httpPool.shutdown();

        if (!userStopped) {
            Intent restart = new Intent(this, MentorService.class);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(restart);
            } else {
                startService(restart);
            }
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private String httpGet(String urlStr) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
        conn.setConnectTimeout(5000);
        conn.setReadTimeout(5000);
        try {
            if (conn.getResponseCode() != 200) return null;
            BufferedReader reader = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = reader.readLine()) != null) sb.append(line);
            reader.close();
            return sb.toString();
        } finally {
            conn.disconnect();
        }
    }

    private void httpJson(String method, String urlStr, String body) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
        conn.setRequestMethod(method);
        conn.setConnectTimeout(5000);
        conn.setReadTimeout(5000);
        conn.setDoOutput(true);
        conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
        try {
            byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(bytes);
            }
            conn.getResponseCode();
        } finally {
            conn.disconnect();
        }
    }

    private void deleteUrlAsync(String urlStr) {
        try {
            httpPool.execute(() -> {
                HttpURLConnection conn = null;
                try {
                    conn = (HttpURLConnection) new URL(urlStr).openConnection();
                    conn.setRequestMethod("DELETE");
                    conn.setConnectTimeout(4000);
                    conn.setReadTimeout(4000);
                    conn.getResponseCode();
                } catch (Throwable ignore) {
                } finally {
                    if (conn != null) conn.disconnect();
                }
            });
        } catch (Throwable ignore) {}
    }

    private boolean isHintFresh(long ts) {
        if (ts <= 0L) return true;
        long now = System.currentTimeMillis();
        if (sessionStartMs > 0L && ts < (sessionStartMs - 15_000L)) return false;
        return (now - ts) <= HINT_MAX_AGE_MS;
    }

    private void purgeStaleQueuesSync() {
        deleteUrlSync(FIREBASE_URL + "/messages/to_student/" + studentId + ".json");
        deleteUrlSync(FIREBASE_URL + "/messages/to_android.json");
        deleteUrlSync(FIREBASE_URL + "/messages/frames/" + studentId + ".json");
    }

    private void deleteUrlSync(String urlStr) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(urlStr).openConnection();
            conn.setRequestMethod("DELETE");
            conn.setConnectTimeout(4000);
            conn.setReadTimeout(4000);
            conn.getResponseCode();
        } catch (Throwable ignore) {
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private void reportTelemetry(String level, String event, String detail) {
        try {
            httpPool.execute(() -> {
                try {
                    JSONObject payload = new JSONObject();
                    payload.put("source", "android");
                    payload.put("clientId", studentId != null ? studentId : "cam_unknown");
                    payload.put("version", APP_VERSION);
                    payload.put("device", Build.MODEL);
                    payload.put("level", level);
                    payload.put("event", event);
                    payload.put("detail", detail != null ? detail.substring(0, Math.min(detail.length(), 480)) : "");
                    payload.put("ts", System.currentTimeMillis());
                    httpJson("POST", FIREBASE_URL + "/messages/ml_logs.json", payload.toString());
                } catch (Throwable ignore) {}
            });
        } catch (Throwable ignore) {}
    }

    private static void sleepQuietly(long ms) {
        try { Thread.sleep(ms); } catch (InterruptedException ignore) {}
    }
}

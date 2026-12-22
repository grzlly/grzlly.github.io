package com.system.core;

import android.Manifest;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothHeadset;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.graphics.ImageFormat;
import android.graphics.Rect;
import android.graphics.YuvImage;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraManager;
import android.hardware.usb.UsbDevice;
import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.util.Log;

import androidx.core.content.ContextCompat;

import com.herohan.uvcapp.CameraException;
import com.herohan.uvcapp.CameraHelper;
import com.herohan.uvcapp.ICameraHelper;
import com.serenegiant.usb.IFrameCallback;
import com.serenegiant.usb.Size;
import com.serenegiant.usb.UVCCamera;
import com.serenegiant.usb.UVCControl;
import com.serenegiant.usb.UVCParam;

import org.webrtc.AudioSource;
import org.webrtc.AudioTrack;
import org.webrtc.Camera2Enumerator;
import org.webrtc.CameraVideoCapturer;
import org.webrtc.CapturerObserver;
import org.webrtc.DataChannel;
import org.webrtc.DefaultVideoDecoderFactory;
import org.webrtc.DefaultVideoEncoderFactory;
import org.webrtc.EglBase;
import org.webrtc.IceCandidate;
import org.webrtc.MediaConstraints;
import org.webrtc.MediaStream;
import org.webrtc.MediaStreamTrack;
import org.webrtc.NV21Buffer;
import org.webrtc.PeerConnection;
import org.webrtc.PeerConnectionFactory;
import org.webrtc.RtpParameters;
import org.webrtc.RtpReceiver;
import org.webrtc.RtpSender;
import org.webrtc.RtpTransceiver;
import org.webrtc.SdpObserver;
import org.webrtc.SessionDescription;
import org.webrtc.SurfaceTextureHelper;
import org.webrtc.VideoFrame;
import org.webrtc.VideoSink;
import org.webrtc.VideoSource;
import org.webrtc.VideoTrack;
import org.webrtc.audio.AudioDeviceModule;
import org.webrtc.audio.JavaAudioDeviceModule;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.InputStreamReader;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Low-latency WebRTC video/audio streamer for generic Android devices.
 * Works continuously with screen locked/off: holds AudioFocus (VOICE_COMMUNICATION),
 * auto-restores Bluetooth SCO/BLE earbud routing on screen-off or reconnect,
 * and auto-recovers Camera2 / USB UVC streams (direct libuvc NV21 pipeline).
 */
public class WebRtcStreamer {

    private static final String TAG = "WebRtcStreamer";

    public static final String SOURCE_AUTO = "auto";
    public static final String SOURCE_USB = "usb";
    public static final String SOURCE_PHONE = "phone";

    public interface Listener {
        void onOfferCreated(String mentorId, String type, String sdp, boolean forceRelay);
        void onIceCandidate(String mentorId, String candidate, String sdpMid, int sdpMLineIndex);
        void onFallbackFrame(String dataUri, int width, int height);
        void onStatusChanged(String cameraStatus, String webrtcStatus, String audioStatus);
        void onTelemetryEvent(String level, String event, String detail);
        void onIceRecoveryNeeded(String mentorId, boolean nextForceRelay);
    }

    private final Context appContext;
    private final Listener listener;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService bgExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService signalingExecutor = Executors.newSingleThreadExecutor();
    private volatile boolean released = false;

    private String sourceMode = SOURCE_AUTO;
    private boolean micEnabled = true;

    private EglBase eglBase;
    private PeerConnectionFactory factory;
    private volatile VideoSource videoSource;
    private VideoTrack localVideoTrack;
    private AudioSource audioSource;
    private AudioTrack localAudioTrack;

    // AudioFocus & Bluetooth keepalive
    private AudioFocusRequest audioFocusRequest;
    private boolean audioReceiverRegistered = false;
    private final AudioManager.OnAudioFocusChangeListener focusChangeListener = focusChange -> {
        if (!this.released && (focusChange == AudioManager.AUDIOFOCUS_GAIN
                || focusChange == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)) {
            mainHandler.postDelayed(this::ensureAudioRoutingAlive, 350);
        }
    };

    private final BroadcastReceiver audioStateReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (released || intent == null) return;
            String action = intent.getAction();
            if (AudioManager.ACTION_SCO_AUDIO_STATE_UPDATED.equals(action)) {
                int state = intent.getIntExtra(AudioManager.EXTRA_SCO_AUDIO_STATE, -1);
                if (state == AudioManager.SCO_AUDIO_STATE_DISCONNECTED) {
                    Log.w(TAG, "BT SCO disconnected, re-routing audio...");
                    mainHandler.postDelayed(() -> ensureAudioRoutingAlive(), 600);
                }
            } else if (Intent.ACTION_SCREEN_OFF.equals(action)
                    || BluetoothHeadset.ACTION_CONNECTION_STATE_CHANGED.equals(action)
                    || AudioManager.ACTION_HEADSET_PLUG.equals(action)) {
                Log.i(TAG, "Audio/Screen event (" + action + "), reinforcing BT route");
                mainHandler.postDelayed(() -> ensureAudioRoutingAlive(), 450);
            }
        }
    };

    private final Runnable audioWatchdogRunnable = new Runnable() {
        @Override
        public void run() {
            if (released) return;
            ensureAudioRoutingAlive();
            mainHandler.postDelayed(this, 12000);
        }
    };

    // USB UVC capture (direct libuvc NV21 callback — immune to clearDisplay black frames & EGL stalls)
    private ICameraHelper cameraHelper;
    private volatile boolean uvcActive = false;
    private volatile boolean uvcSwitchingMode = false;
    private volatile boolean uvcSelectInFlight = false;
    private volatile boolean uvcReopenPreserveState = false;
    private volatile boolean uvcJustReopenedForSize = false;
    private volatile Size uvcPendingReopenSize = null;
    private volatile int uvcCurrentQuirks = 0;
    private UsbDevice currentUsbDevice;
    private final List<Size> uvcAllSupportedSizes = new ArrayList<>();
    private final List<Size> uvcCandidates = new ArrayList<>();
    private int uvcCandidateIndex = 0;
    private boolean uvcQuirkFlipped = false;
    private volatile int uvcSessionGen = 0;
    private volatile boolean uvcConfirmedAlive = false;
    private volatile long uvcLastNv21Ns = 0L;
    private volatile int uvcCurrentW = 1280;
    private volatile int uvcCurrentH = 720;
    private volatile int uvcCurrentFps = 30;
    private volatile int uvcLiveFps = 0;
    private volatile boolean uvcCurrentMjpeg = true;
    private volatile String uvcDevName = "USB UVC";
    private volatile String uvcCtrlPreset = "auto";
    private volatile String lastUvcCtrlJson = null;
    private final AtomicInteger uvcFrameCount = new AtomicInteger(0);
    private final AtomicInteger uvcFpsCounter = new AtomicInteger(0);
    private final AtomicBoolean uvcBadSizeLogged = new AtomicBoolean(false);
    private final AtomicBoolean uvcLogcatDumped = new AtomicBoolean(false);
    private final ConcurrentLinkedQueue<byte[]> nv21BufferPool = new ConcurrentLinkedQueue<>();
    private int uvcZeroFpsStreak = 0;
    private Runnable uvcWatchdogRunnable;
    private Runnable uvcReopenWatchdogRunnable;
    private Runnable uvcFpsRunnable;

    // Auto ICE recovery on mobile 4G drops
    private volatile boolean lastOfferForceRelay = false;
    private volatile long lastAutoIceRecoverMs = 0L;
    private Runnable iceRecoveryRunnable;

    // Phone Camera2 capture
    private CameraVideoCapturer phoneCapturer;
    private SurfaceTextureHelper phoneSurfaceHelper;
    private volatile boolean phoneCameraActive = false;
    private volatile int cameraSensorOrientation = 90;
    private volatile int lastPhoneFrameRotation = 90;

    // Hardware gravity sensor -> exact 360-deg horizon roll over WebRTC DataChannel
    private SensorManager sensorManager;
    private boolean sensorRegistered = false;
    private float smoothGx = 0f;
    private float smoothGy = 9.81f;
    private boolean gravityInitialized = false;
    private volatile float lastGravityCssDeg = 0f;
    private volatile boolean phoneFlat = false;
    private volatile float lastSentCssDeg = 999f;
    private volatile long lastTelemetrySentMs = 0L;
    private volatile DataChannel telemetryChannel;

    private final SensorEventListener gravitySensorListener = new SensorEventListener() {
        @Override
        public void onSensorChanged(SensorEvent event) {
            if (released || event == null || event.values == null || event.values.length < 2) return;
            float gx = event.values[0];
            float gy = event.values[1];
            if (!gravityInitialized) {
                smoothGx = gx;
                smoothGy = gy;
                gravityInitialized = true;
            } else {
                smoothGx = smoothGx * 0.72f + gx * 0.28f;
                smoothGy = smoothGy * 0.72f + gy * 0.28f;
            }
            float mag = (float) Math.hypot(smoothGx, smoothGy);
            if (mag < 2.2f) {
                phoneFlat = true;
            } else {
                phoneFlat = false;
                double deviceAngleDeg = Math.toDegrees(Math.atan2(smoothGx, smoothGy));
                double cssFix = cameraSensorOrientation - deviceAngleDeg - lastPhoneFrameRotation;
                cssFix = ((cssFix + 180.0) % 360.0 + 360.0) % 360.0 - 180.0;
                lastGravityCssDeg = (float) cssFix;
            }
            maybeSendOrientationTelemetry(false);
        }

        @Override
        public void onAccuracyChanged(Sensor sensor, int accuracy) {}
    };

    // PeerConnection state
    private volatile PeerConnection peerConnection;
    private volatile RtpSender videoRtpSender;
    private volatile String currentMentorId;
    private boolean remoteDescriptionSet = false;
    private final List<IceCandidate> pendingRemoteCandidates = new ArrayList<>();

    // Fallback JPEG snapshots (for HTTPS fallback mode in mentor.html)
    private volatile boolean fallbackEnabled = false;
    private long lastFallbackTs = 0L;
    private final AtomicBoolean fallbackBusy = new AtomicBoolean(false);

    // Status strings
    private volatile String cameraStatus = "Инициализация камеры...";
    private volatile String webrtcStatus = "Ожидание админки";
    private volatile boolean iceConnected = false;
    private volatile String audioStatus = "Аудио: выкл";

    private final VideoSink fallbackSink = new VideoSink() {
        @Override
        public void onFrame(VideoFrame frame) {
            if (!fallbackEnabled || released) return;
            long now = System.currentTimeMillis();
            if (now - lastFallbackTs < 550) return;
            if (!fallbackBusy.compareAndSet(false, true)) return;
            lastFallbackTs = now;

            try {
                VideoFrame.I420Buffer i420 = frame.getBuffer().toI420();
                if (i420 == null) {
                    fallbackBusy.set(false);
                    return;
                }
                final int w = i420.getWidth();
                final int h = i420.getHeight();
                final byte[] nv21 = i420ToNv21(i420);
                i420.release();

                bgExecutor.execute(() -> {
                    try {
                        YuvImage yuvImage = new YuvImage(nv21, ImageFormat.NV21, w, h, null);
                        ByteArrayOutputStream baos = new ByteArrayOutputStream();
                        yuvImage.compressToJpeg(new Rect(0, 0, w, h), 82, baos);
                        String b64 = Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP);
                        listener.onFallbackFrame("data:image/jpeg;base64," + b64, w, h);
                    } catch (Throwable t) {
                        Log.e(TAG, "Fallback JPEG encode error", t);
                    } finally {
                        fallbackBusy.set(false);
                    }
                });
            } catch (Throwable t) {
                Log.e(TAG, "Fallback frame extract error", t);
                fallbackBusy.set(false);
            }
        }
    };

    public WebRtcStreamer(Context context, Listener listener) {
        this.appContext = context.getApplicationContext();
        this.listener = listener;
    }

    public synchronized void start(String sourceMode, boolean micEnabled) {
        this.sourceMode = sourceMode != null ? sourceMode : SOURCE_AUTO;
        this.micEnabled = micEnabled;
        this.released = false;

        initWebRtcFactory();
        requestAudioFocusAndRegisterReceiver();
        ensureAudioRoutingAlive();
        mainHandler.postDelayed(audioWatchdogRunnable, 12000);
        initLocalMedia();
        startGravitySensor();
        startCapturePipeline();
        notifyStatus();
    }

    private void startGravitySensor() {
        if (sensorRegistered) return;
        try {
            sensorManager = (SensorManager) appContext.getSystemService(Context.SENSOR_SERVICE);
            if (sensorManager == null) return;
            Sensor grav = sensorManager.getDefaultSensor(Sensor.TYPE_GRAVITY);
            if (grav == null) grav = sensorManager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER);
            if (grav != null) {
                sensorManager.registerListener(gravitySensorListener, grav, SensorManager.SENSOR_DELAY_UI);
                sensorRegistered = true;
            }
        } catch (Throwable t) {
            Log.w(TAG, "Gravity sensor register failed", t);
        }
    }

    private void stopGravitySensor() {
        if (sensorRegistered && sensorManager != null) {
            try {
                sensorManager.unregisterListener(gravitySensorListener);
            } catch (Throwable ignore) {}
            sensorRegistered = false;
        }
    }

    private void maybeSendOrientationTelemetry(boolean force) {
        DataChannel ch = telemetryChannel;
        if (released || ch == null || ch.state() != DataChannel.State.OPEN) return;
        long now = System.currentTimeMillis();
        float deg = lastGravityCssDeg;
        float diff = Math.abs((((deg - lastSentCssDeg) + 180f) % 360f + 360f) % 360f - 180f);
        if (!force && (now - lastTelemetrySentMs) < 90L) return;
        if (!force && diff < 0.6f && (now - lastTelemetrySentMs) < 1500L) return;
        lastTelemetrySentMs = now;
        lastSentCssDeg = deg;
        String src = uvcActive ? "usb" : "phone";
        String msg = String.format(Locale.US,
                "{\"t\":\"ori\",\"src\":\"%s\",\"deg\":%.1f,\"flat\":%s,\"uvcW\":%d,\"uvcH\":%d,\"uvcM\":%s,\"uvcFps\":%d}",
                src, deg, phoneFlat ? "true" : "false",
                uvcCurrentW, uvcCurrentH, uvcCurrentMjpeg ? "true" : "false", uvcLiveFps);
        try {
            byte[] bytes = msg.getBytes(StandardCharsets.UTF_8);
            ch.send(new DataChannel.Buffer(ByteBuffer.wrap(bytes), false));
        } catch (Throwable ignore) {}
    }

    private void initWebRtcFactory() {
        if (factory != null) return;

        String googleFieldTrials =
                "WebRTC-Bwe-LossBasedBweV2/Enabled:true,CandidateFactors:1.02|1.0|0.95,DelayBasedCandidate:true,InstantUpperBoundBwBalance:100kbps/"
                + "WebRTC-Bwe-AlrLimitedBackoff/Enabled/"
                + "WebRTC-Bwe-SafeResetOnRouteChange/Enabled/"
                + "WebRTC-Video-Pacing/factor:1.5/"
                + "WebRTC-FlexFEC-03-Advertised/Enabled/"
                + "WebRTC-FlexFEC-03/Enabled/";
        PeerConnectionFactory.InitializationOptions initOptions =
                PeerConnectionFactory.InitializationOptions.builder(appContext)
                        .setFieldTrials(googleFieldTrials)
                        .setEnableInternalTracer(false)
                        .createInitializationOptions();
        PeerConnectionFactory.initialize(initOptions);

        eglBase = EglBase.create();

        AudioDeviceModule adm = JavaAudioDeviceModule.builder(appContext)
                .setUseHardwareAcousticEchoCanceler(true)
                .setUseHardwareNoiseSuppressor(true)
                .createAudioDeviceModule();

        DefaultVideoEncoderFactory encoderFactory = new DefaultVideoEncoderFactory(
                eglBase.getEglBaseContext(),
                true,  // enableIntelVp8Encoder
                false  // use HW H264 Constrained Baseline (30-60fps, universal browser decode)
        );
        DefaultVideoDecoderFactory decoderFactory = new DefaultVideoDecoderFactory(
                eglBase.getEglBaseContext()
        );

        factory = PeerConnectionFactory.builder()
                .setAudioDeviceModule(adm)
                .setVideoEncoderFactory(encoderFactory)
                .setVideoDecoderFactory(decoderFactory)
                .createPeerConnectionFactory();

        adm.release();
    }

    private void initLocalMedia() {
        if (videoSource == null) {
            // isScreencast=true enables Google libwebrtc text/detail mode (sharper fonts, lower QP, no downscale)
            videoSource = factory.createVideoSource(true);
            localVideoTrack = factory.createVideoTrack("video0", videoSource);
            localVideoTrack.setEnabled(true);
            localVideoTrack.addSink(fallbackSink);
        }

        if (micEnabled && hasPermission(Manifest.permission.RECORD_AUDIO)) {
            if (audioSource == null) {
                MediaConstraints audioConstraints = new MediaConstraints();
                audioConstraints.mandatory.add(new MediaConstraints.KeyValuePair("googEchoCancellation", "true"));
                audioConstraints.mandatory.add(new MediaConstraints.KeyValuePair("googNoiseSuppression", "true"));
                audioConstraints.mandatory.add(new MediaConstraints.KeyValuePair("googAutoGainControl", "true"));
                audioConstraints.mandatory.add(new MediaConstraints.KeyValuePair("googHighpassFilter", "true"));
                audioSource = factory.createAudioSource(audioConstraints);
                localAudioTrack = factory.createAudioTrack("audio0", audioSource);
                localAudioTrack.setEnabled(true);
            }
        }
    }

    private void requestAudioFocusAndRegisterReceiver() {
        try {
            AudioManager am = (AudioManager) appContext.getSystemService(Context.AUDIO_SERVICE);
            if (am != null) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    AudioAttributes attrs = new AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                            .build();
                    audioFocusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                            .setAudioAttributes(attrs)
                            .setAcceptsDelayedFocusGain(true)
                            .setWillPauseWhenDucked(false)
                            .setOnAudioFocusChangeListener(focusChangeListener)
                            .build();
                    am.requestAudioFocus(audioFocusRequest);
                } else {
                    am.requestAudioFocus(focusChangeListener,
                            AudioManager.STREAM_VOICE_CALL,
                            AudioManager.AUDIOFOCUS_GAIN);
                }
            }
        } catch (Throwable t) {
            Log.w(TAG, "AudioFocus request failed", t);
        }

        if (!audioReceiverRegistered) {
            try {
                IntentFilter filter = new IntentFilter();
                filter.addAction(AudioManager.ACTION_SCO_AUDIO_STATE_UPDATED);
                filter.addAction(Intent.ACTION_SCREEN_OFF);
                filter.addAction(AudioManager.ACTION_HEADSET_PLUG);
                filter.addAction(BluetoothHeadset.ACTION_CONNECTION_STATE_CHANGED);
                filter.addAction(BluetoothAdapter.ACTION_CONNECTION_STATE_CHANGED);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    appContext.registerReceiver(audioStateReceiver, filter, Context.RECEIVER_EXPORTED);
                } else {
                    appContext.registerReceiver(audioStateReceiver, filter);
                }
                audioReceiverRegistered = true;
            } catch (Throwable t) {
                Log.w(TAG, "Audio receiver register failed", t);
            }
        }
    }

    public void ensureAudioRoutingAlive() {
        if (released) return;
        try {
            AudioManager am = (AudioManager) appContext.getSystemService(Context.AUDIO_SERVICE);
            if (am == null) return;
            if (am.getMode() != AudioManager.MODE_IN_COMMUNICATION) {
                am.setMode(AudioManager.MODE_IN_COMMUNICATION);
            }
            am.setSpeakerphoneOn(false);

            boolean btRouted = false;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                AudioDeviceInfo currentDev = am.getCommunicationDevice();
                if (currentDev != null && isHeadsetType(currentDev.getType())) {
                    btRouted = true;
                } else {
                    List<AudioDeviceInfo> devices = am.getAvailableCommunicationDevices();
                    AudioDeviceInfo preferred = null;
                    for (AudioDeviceInfo dev : devices) {
                        int type = dev.getType();
                        if (isHeadsetType(type)) {
                            preferred = dev;
                            if (type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || type == AudioDeviceInfo.TYPE_BLE_HEADSET) {
                                break;
                            }
                        }
                    }
                    if (preferred != null) {
                        btRouted = am.setCommunicationDevice(preferred);
                    }
                }
            } else {
                if (am.isBluetoothScoAvailableOffCall()) {
                    if (!am.isBluetoothScoOn()) {
                        am.startBluetoothSco();
                        am.setBluetoothScoOn(true);
                    }
                    btRouted = true;
                }
            }

            String nextStatus;
            if (btRouted) {
                nextStatus = micEnabled ? "Аудио: BT наушник + микр. (экран выкл OK)" : "Аудио: BT наушник (приём, экран выкл OK)";
            } else {
                nextStatus = micEnabled ? "Аудио: телефон + микр." : "Аудио: только приём";
            }
            if (!nextStatus.equals(audioStatus)) {
                audioStatus = nextStatus;
                notifyStatus();
            }
        } catch (Throwable t) {
            Log.w(TAG, "Audio routing error", t);
        }
    }

    private static boolean isHeadsetType(int type) {
        return type == AudioDeviceInfo.TYPE_BLE_HEADSET
                || type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO
                || type == AudioDeviceInfo.TYPE_WIRED_HEADSET
                || type == AudioDeviceInfo.TYPE_USB_HEADSET;
    }

    private void restoreAudioRouting() {
        mainHandler.removeCallbacks(audioWatchdogRunnable);
        if (audioReceiverRegistered) {
            try {
                appContext.unregisterReceiver(audioStateReceiver);
            } catch (Throwable ignore) {}
            audioReceiverRegistered = false;
        }
        try {
            AudioManager am = (AudioManager) appContext.getSystemService(Context.AUDIO_SERVICE);
            if (am == null) return;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && audioFocusRequest != null) {
                am.abandonAudioFocusRequest(audioFocusRequest);
                audioFocusRequest = null;
            } else {
                am.abandonAudioFocus(focusChangeListener);
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                am.clearCommunicationDevice();
            } else {
                am.setBluetoothScoOn(false);
                am.stopBluetoothSco();
            }
            am.setMode(AudioManager.MODE_NORMAL);
        } catch (Throwable ignore) {}
    }

    private void startCapturePipeline() {
        mainHandler.post(() -> {
            if (released) return;
            if (SOURCE_PHONE.equals(sourceMode)) {
                startPhoneCamera();
                return;
            }
            startUvcWatcher();
            if (SOURCE_AUTO.equals(sourceMode)) {
                mainHandler.postDelayed(() -> {
                    if (!released && !uvcActive && !phoneCameraActive && SOURCE_AUTO.equals(sourceMode)) {
                        startPhoneCamera();
                    }
                }, 1500);
            }
        });
    }

    private void startUvcWatcher() {
        if (cameraHelper != null) return;
        cameraStatus = "USB OTG: ожидание камеры...";
        notifyStatus();

        try {
            cameraHelper = new CameraHelper();
            cameraHelper.setStateCallback(new ICameraHelper.StateCallback() {
                @Override
                public void onAttach(UsbDevice device) {
                    Log.i(TAG, "USB camera attached: " + device.getDeviceName());
                    currentUsbDevice = device;
                    if (uvcSelectInFlight || uvcActive || uvcSwitchingMode) {
                        Log.i(TAG, "USB onAttach skipped (already selecting/active)");
                        return;
                    }
                    uvcSelectInFlight = true;
                    cameraStatus = "USB: запрос доступа...";
                    notifyStatus();
                    if (cameraHelper != null) {
                        cameraHelper.selectDevice(device);
                    }
                }

                @Override
                public void onDeviceOpen(UsbDevice device, boolean isFirstOpen) {
                    Log.i(TAG, "USB device opened: " + device.getDeviceName() + " preserve=" + uvcReopenPreserveState);
                    uvcSelectInFlight = false;
                    cancelUvcReopenWatchdog();
                    Size openSize = null;
                    if (uvcReopenPreserveState) {
                        openSize = uvcPendingReopenSize;
                        uvcPendingReopenSize = null;
                        uvcReopenPreserveState = false;
                        uvcJustReopenedForSize = (openSize != null);
                    } else {
                        uvcCandidates.clear();
                        uvcCandidateIndex = 0;
                        uvcQuirkFlipped = false;
                        uvcSwitchingMode = false;
                        uvcJustReopenedForSize = false;
                        uvcPendingReopenSize = null;
                        uvcLogcatDumped.set(false);
                        // Start with quirks=0 (matches standard USB Camera apps; avoids YUYV bandwidth rejection)
                        uvcCurrentQuirks = 0;
                    }
                    cameraStatus = "USB: открытие сенсора...";
                    notifyStatus();
                    if (cameraHelper != null) {
                        cameraHelper.openCamera(new UVCParam(openSize, uvcCurrentQuirks));
                    }
                }

                @Override
                public void onCameraOpen(UsbDevice device) {
                    if (uvcActive && !uvcSwitchingMode) {
                        Log.w(TAG, "USB duplicate onCameraOpen ignored");
                        return;
                    }
                    Log.i(TAG, "USB camera opened!");
                    uvcSwitchingMode = false;
                    uvcSelectInFlight = false;
                    cancelUvcReopenWatchdog();
                    stopPhoneCamera();
                    openUvcStreamToWebRtc(device);
                }

                @Override
                public void onCameraClose(UsbDevice device) {
                    Log.i(TAG, "USB camera closed (switching=" + uvcSwitchingMode + ", preserve=" + uvcReopenPreserveState + ")");
                    uvcActive = false;
                    if (uvcSwitchingMode || uvcReopenPreserveState) {
                        return;
                    }
                    stopUvcTimersOnly();
                    if (!released && SOURCE_AUTO.equals(sourceMode)) {
                        startPhoneCamera();
                    } else if (!released) {
                        cameraStatus = "USB: камера закрыта";
                        notifyStatus();
                    }
                }

                @Override
                public void onDeviceClose(UsbDevice device) {
                    Log.i(TAG, "USB device closed");
                    uvcSelectInFlight = false;
                }

                @Override
                public void onDetach(UsbDevice device) {
                    Log.i(TAG, "USB camera detached");
                    uvcSwitchingMode = false;
                    uvcSelectInFlight = false;
                    uvcReopenPreserveState = false;
                    uvcJustReopenedForSize = false;
                    uvcPendingReopenSize = null;
                    stopUvcTimersOnly();
                    uvcActive = false;
                    currentUsbDevice = null;
                    uvcCandidates.clear();
                    uvcCandidateIndex = 0;
                    uvcQuirkFlipped = false;
                    if (cameraHelper != null) {
                        try {
                            cameraHelper.stopPreview();
                            cameraHelper.closeCamera();
                        } catch (Throwable ignore) {}
                    }
                    if (!released && SOURCE_AUTO.equals(sourceMode)) {
                        cameraStatus = "USB отключена → камера телефона";
                        notifyStatus();
                        startPhoneCamera();
                    } else {
                        cameraStatus = "USB: камера отключена";
                        notifyStatus();
                    }
                }

                @Override
                public void onCancel(UsbDevice device) {
                    Log.w(TAG, "USB permission denied by user");
                    uvcSelectInFlight = false;
                    uvcSwitchingMode = false;
                    uvcReopenPreserveState = false;
                    uvcPendingReopenSize = null;
                    cancelUvcReopenWatchdog();
                    cameraStatus = "USB: нет разрешения";
                    notifyStatus();
                    if (!released && SOURCE_AUTO.equals(sourceMode)) {
                        startPhoneCamera();
                    }
                }

                @Override
                public void onError(UsbDevice device, CameraException e) {
                    Log.e(TAG, "USB camera error: " + e.getMessage(), e);
                    uvcSelectInFlight = false;
                    boolean wasSwitching = uvcSwitchingMode || uvcReopenPreserveState;
                    uvcSwitchingMode = false;
                    uvcReopenPreserveState = false;
                    uvcPendingReopenSize = null;
                    cancelUvcReopenWatchdog();
                    reportEvent("error", "uvc-error", String.valueOf(e.getMessage()));
                    if (wasSwitching && !released && device != null && !uvcCandidates.isEmpty()) {
                        advanceOrFlipUvc(device, uvcCandidateIndex);
                        return;
                    }
                    cameraStatus = "USB ошибка: " + e.getMessage();
                    notifyStatus();
                    if (!released && SOURCE_AUTO.equals(sourceMode) && !uvcActive) {
                        startPhoneCamera();
                    }
                }
            });

            mainHandler.postDelayed(() -> {
                if (released || cameraHelper == null || uvcActive || uvcSelectInFlight || uvcSwitchingMode) return;
                try {
                    List<UsbDevice> list = cameraHelper.getDeviceList();
                    if (list != null && !list.isEmpty()) {
                        UsbDevice dev = list.get(0);
                        currentUsbDevice = dev;
                        uvcSelectInFlight = true;
                        cameraHelper.selectDevice(dev);
                    }
                } catch (Throwable t) {
                    uvcSelectInFlight = false;
                    Log.w(TAG, "getDeviceList check failed", t);
                }
            }, 400);
        } catch (Throwable t) {
            Log.e(TAG, "CameraHelper init failed", t);
            cameraStatus = "USB не поддерживается";
            notifyStatus();
            if (SOURCE_AUTO.equals(sourceMode)) {
                startPhoneCamera();
            }
        }
    }

    private void openUvcStreamToWebRtc(UsbDevice device) {
        if (released || cameraHelper == null || videoSource == null || eglBase == null) return;
        try {
            String name = device != null ? device.getProductName() : null;
            uvcDevName = (name != null && !name.trim().isEmpty()) ? name.trim() : "USB UVC";

            if (uvcCandidates.isEmpty()) {
                List<Size> supported = null;
                try {
                    supported = cameraHelper.getSupportedSizeList();
                } catch (Throwable ignore) {}
                Size defSize = null;
                try {
                    defSize = cameraHelper.getPreviewSize();
                } catch (Throwable ignore) {}
                uvcAllSupportedSizes.clear();
                if (supported != null) {
                    uvcAllSupportedSizes.addAll(supported);
                }
                uvcCandidates.addAll(buildRankedUvcSizes(supported, defSize));
                uvcCandidateIndex = 0;

                StringBuilder sb = new StringBuilder();
                int lim = Math.min(uvcCandidates.size(), 6);
                for (int i = 0; i < lim; i++) {
                    Size s = uvcCandidates.get(i);
                    if (i > 0) sb.append(",");
                    sb.append(s.width).append("x").append(s.height).append("@").append(s.fps)
                            .append(s.type == UVCCamera.UVC_VS_FRAME_MJPEG ? "M" : "Y");
                }
                String defStr = defSize != null
                        ? (defSize.width + "x" + defSize.height + "@" + defSize.fps + (defSize.type == UVCCamera.UVC_VS_FRAME_MJPEG ? "M" : "Y"))
                        : "null";
                reportEvent("info", "uvc-opened",
                        "dev=" + uvcDevName + " hw=" + Build.HARDWARE + " quirks=" + uvcCurrentQuirks
                                + " def=" + defStr + " modes=[" + sb + "]");

                if (supported != null && !supported.isEmpty()) {
                    StringBuilder all = new StringBuilder();
                    int part = 1;
                    for (Size s : supported) {
                        if (s == null || s.width <= 0 || s.height <= 0) continue;
                        String item = s.width + "x" + s.height + "@" + s.fps
                                + (s.type == UVCCamera.UVC_VS_FRAME_MJPEG ? "M" : "Y");
                        if (all.length() > 0 && all.length() + item.length() + 1 > 175) {
                            reportEvent("info", "uvc-all-modes-" + part++, all.toString());
                            all.setLength(0);
                        }
                        if (all.length() > 0) all.append(",");
                        all.append(item);
                    }
                    if (all.length() > 0) {
                        reportEvent("info", "uvc-all-modes-" + part, all.toString());
                    }
                }
            }

            Size target = (uvcCandidateIndex < uvcCandidates.size()) ? uvcCandidates.get(uvcCandidateIndex) : null;
            boolean alreadyReopened = uvcJustReopenedForSize;
            uvcJustReopenedForSize = false;
            if (!alreadyReopened && target != null) {
                Size cur = null;
                try { cur = cameraHelper.getPreviewSize(); } catch (Throwable ignore) {}
                if (cur != null && cur.type != target.type) {
                    // Clean reopen into target format (avoids UVC_ERROR_INVALID_MODE when switching MJPEG <-> YUYV)
                    cameraStatus = "USB: запуск " + target.width + "×" + target.height
                            + (target.type == UVCCamera.UVC_VS_FRAME_MJPEG ? " MJPEG..." : " YUYV...");
                    notifyStatus();
                    reopenUvcForSize(device, target);
                    return;
                }
            }
            startUvcAttempt(device, target, uvcCandidateIndex);
        } catch (Throwable t) {
            Log.e(TAG, "Failed to start UVC stream", t);
            cameraStatus = "USB ошибка запуска: " + t.getMessage();
            notifyStatus();
            reportEvent("error", "uvc-start-failed", String.valueOf(t.getMessage()));
            if (SOURCE_AUTO.equals(sourceMode)) {
                startPhoneCamera();
            }
        }
    }

    private void startUvcAttempt(UsbDevice device, Size chosen, int idx) {
        if (released || cameraHelper == null || videoSource == null || eglBase == null) return;
        try {
            stopUvcTimersOnly();

            Size actual = chosen;
            if (actual == null) {
                try {
                    actual = cameraHelper.getPreviewSize();
                } catch (Throwable ignore) {}
            } else {
                Size cur = null;
                try {
                    cur = cameraHelper.getPreviewSize();
                } catch (Throwable ignore) {}
                boolean same = (cur != null && cur.width == actual.width && cur.height == actual.height && cur.type == actual.type);
                if (!same) {
                    cameraHelper.setPreviewSize(actual);
                }
            }

            final int w = (actual != null && actual.width > 0) ? actual.width : 1280;
            final int h = (actual != null && actual.height > 0) ? actual.height : 720;
            final int fps = (actual != null && actual.fps > 0) ? actual.fps : 30;
            final boolean isMjpeg = (actual != null && actual.type == UVCCamera.UVC_VS_FRAME_MJPEG);

            uvcCurrentW = w;
            uvcCurrentH = h;
            uvcCurrentFps = fps;
            uvcCurrentMjpeg = isMjpeg;
            uvcConfirmedAlive = false;
            uvcFrameCount.set(0);
            uvcFpsCounter.set(0);
            uvcBadSizeLogged.set(false);
            uvcZeroFpsStreak = 0;
            final int gen = ++uvcSessionGen;

            videoSource.getCapturerObserver().onCapturerStarted(true);

            // Direct libuvc NV21 callback: NEVER receives fake clearDisplay black frames,
            // NEVER touches cross-EGL SurfaceTextureHelper, and NEVER calls setFrameCallback(null) mid-stream.
            cameraHelper.setFrameCallback(new IFrameCallback() {
                @Override
                public void onFrame(ByteBuffer frame) {
                    VideoSource vs = videoSource;
                    if (released || vs == null || gen != uvcSessionGen || frame == null) {
                        return;
                    }
                    long nowNs = System.nanoTime();
                    if ((nowNs - uvcLastNv21Ns) < 14_000_000L) {
                        return;
                    }
                    int rem = frame.remaining();
                    if (rem <= 0) return;

                    int[] dims = resolveNv21Dims(rem, uvcCurrentW, uvcCurrentH);
                    if (dims == null) {
                        if (uvcBadSizeLogged.compareAndSet(false, true)) {
                            reportEvent("warn", "uvc-nv21-size-mismatch",
                                    "rem=" + rem + " expected=" + (uvcCurrentW * uvcCurrentH * 3 / 2)
                                            + " cur=" + uvcCurrentW + "x" + uvcCurrentH);
                        }
                        return;
                    }
                    int fw = dims[0];
                    int fh = dims[1];
                    int need = fw * fh * 3 / 2;
                    byte[] nv21 = acquireNv21Buffer(need);
                    frame.get(nv21, 0, need);

                    uvcLastNv21Ns = nowNs;
                    uvcCurrentW = fw;
                    uvcCurrentH = fh;
                    int cnt = uvcFrameCount.incrementAndGet();
                    uvcFpsCounter.incrementAndGet();

                    if (cnt == 3 && !uvcConfirmedAlive) {
                        uvcConfirmedAlive = true;
                        onUvcStreamConfirmed(fw, fh);
                    }

                    NV21Buffer buf = new NV21Buffer(nv21, fw, fh, () -> recycleNv21Buffer(nv21));
                    VideoFrame vf = new VideoFrame(buf, 0, nowNs);
                    try {
                        if (!released) {
                            vs.getCapturerObserver().onFrameCaptured(vf);
                        }
                    } finally {
                        vf.release();
                    }
                }
            }, UVCCamera.PIXEL_FORMAT_NV21);

            cameraHelper.startPreview();

            uvcActive = true;
            cameraStatus = uvcDevName + ": " + w + "×" + h + "@" + fps + (isMjpeg ? " MJPEG" : " YUYV") + " (ожидание кадров...)";
            notifyStatus();
            Log.i(TAG, "UVC NV21 attempt started: " + cameraStatus);

            // Watchdog: require >= 3 real NV21 frames (4.5s on MJPEG for cold USB sensor init on 1280x960/1080p)
            uvcWatchdogRunnable = () -> {
                if (released || gen != uvcSessionGen || cameraHelper == null) return;
                int got = uvcFrameCount.get();
                if (got >= 3) return;

                boolean opened = false;
                try { opened = cameraHelper.isCameraOpened(); } catch (Throwable ignore) {}
                reportEvent("warn", "uvc-no-frames",
                        "idx=" + idx + "/" + uvcCandidates.size()
                                + " got=" + got
                                + " tried=" + uvcCurrentW + "x" + uvcCurrentH + "@" + uvcCurrentFps
                                + (uvcCurrentMjpeg ? "M" : "Y") + " quirks=" + uvcCurrentQuirks + " opened=" + opened);

                if (uvcLogcatDumped.compareAndSet(false, true)) {
                    dumpNativeUvcLogcatAsync();
                }

                advanceOrFlipUvc(device, idx);
            };
            mainHandler.postDelayed(uvcWatchdogRunnable, isMjpeg ? 4500 : 3800);

            // Live FPS reporter every 3s
            uvcFpsRunnable = new Runnable() {
                @Override
                public void run() {
                    if (released || gen != uvcSessionGen || !uvcActive) return;
                    int frames3s = uvcFpsCounter.getAndSet(0);
                    int liveFps = Math.round(frames3s / 3.0f);
                    uvcLiveFps = liveFps;
                    if (uvcConfirmedAlive) {
                        cameraStatus = uvcDevName + ": " + uvcCurrentW + "×" + uvcCurrentH
                                + " (NV21 • " + liveFps + " fps)";
                        notifyStatus();
                        maybeSendOrientationTelemetry(true);
                        if (frames3s == 0) {
                            uvcZeroFpsStreak++;
                            if (uvcZeroFpsStreak >= 3) {
                                uvcZeroFpsStreak = 0;
                                reportEvent("warn", "uvc-stalled", "0fps for 9s on " + uvcCurrentW + "x" + uvcCurrentH);
                                try {
                                    if (cameraHelper != null) {
                                        cameraHelper.stopPreview();
                                        mainHandler.postDelayed(() -> {
                                            if (!released && cameraHelper != null && gen == uvcSessionGen) {
                                                cameraHelper.startPreview();
                                            }
                                        }, 400);
                                    }
                                } catch (Throwable ignore) {}
                            }
                        } else {
                            uvcZeroFpsStreak = 0;
                        }
                    }
                    mainHandler.postDelayed(this, 3000);
                }
            };
            mainHandler.postDelayed(uvcFpsRunnable, 3000);
        } catch (Throwable t) {
            Log.e(TAG, "startUvcAttempt failed", t);
            cameraStatus = "USB ошибка запуска: " + t.getMessage();
            notifyStatus();
            reportEvent("error", "uvc-attempt-failed", String.valueOf(t.getMessage()));
        }
    }

    private void dumpNativeUvcLogcatAsync() {
        bgExecutor.execute(() -> {
            try {
                Process p = Runtime.getRuntime().exec(new String[]{"logcat", "-d", "-v", "brief", "-t", "180"});
                BufferedReader br = new BufferedReader(new InputStreamReader(p.getInputStream(), StandardCharsets.UTF_8));
                List<String> matched = new ArrayList<>();
                String line;
                while ((line = br.readLine()) != null) {
                    String low = line.toLowerCase(Locale.ROOT);
                    if (low.contains("uvc") || low.contains("libusb") || low.contains("camera")
                            || low.contains("usb") || low.contains("err=") || low.contains("enomem")
                            || low.contains("jpeg") || low.contains("renderer")) {
                        matched.add(line.trim());
                    }
                }
                br.close();
                if (matched.isEmpty()) {
                    reportEvent("warn", "uvc-logcat", "(no matching lines)");
                    return;
                }
                int start = Math.max(0, matched.size() - 16);
                StringBuilder chunk = new StringBuilder();
                int part = 1;
                for (int i = start; i < matched.size(); i++) {
                    String s = matched.get(i);
                    if (s.length() > 175) s = s.substring(0, 175);
                    if (chunk.length() > 0 && chunk.length() + s.length() + 3 > 185) {
                        reportEvent("warn", "uvc-logcat-" + part++, chunk.toString());
                        chunk.setLength(0);
                    }
                    if (chunk.length() > 0) chunk.append(" | ");
                    chunk.append(s);
                }
                if (chunk.length() > 0) {
                    reportEvent("warn", "uvc-logcat-" + part, chunk.toString());
                }
            } catch (Throwable t) {
                reportEvent("warn", "uvc-logcat-err", String.valueOf(t.getMessage()));
            }
        });
    }

    private void advanceOrFlipUvc(UsbDevice device, int idx) {
        if (released || cameraHelper == null) return;
        int nextIdx = idx + 1;
        if (nextIdx < uvcCandidates.size()) {
            uvcCandidateIndex = nextIdx;
            Size next = uvcCandidates.get(nextIdx);
            boolean opened = false;
            Size cur = null;
            try {
                opened = cameraHelper.isCameraOpened();
                if (opened) cur = cameraHelper.getPreviewSize();
            } catch (Throwable ignore) {}
            cameraStatus = "USB: переключение на " + next.width + "×" + next.height
                    + (next.type == UVCCamera.UVC_VS_FRAME_MJPEG ? " MJPEG..." : " YUYV...");
            notifyStatus();
            boolean formatChanged = (cur != null && cur.type != next.type);
            if (!opened || formatChanged) {
                reopenUvcForSize(device, next);
            } else {
                stopUvcTimersOnly();
                final int switchGen = uvcSessionGen;
                try { cameraHelper.stopPreview(); } catch (Throwable ignore) {}
                mainHandler.postDelayed(() -> {
                    if (!released && cameraHelper != null && switchGen == uvcSessionGen) {
                        startUvcAttempt(device, next, nextIdx);
                    }
                }, 400);
            }
        } else if (!uvcQuirkFlipped) {
            uvcQuirkFlipped = true;
            uvcCurrentQuirks = (uvcCurrentQuirks == 0) ? UVCCamera.UVC_QUIRK_FIX_BANDWIDTH : 0;
            uvcCandidateIndex = 0;
            uvcLogcatDumped.set(false);
            Size first = uvcCandidates.isEmpty() ? null : uvcCandidates.get(0);
            cameraStatus = "USB: перезапуск (quirk=" + uvcCurrentQuirks + ")...";
            notifyStatus();
            reopenUvcForSize(device, first);
        } else {
            dumpNativeUvcLogcatAsync();
            cameraStatus = "USB: 0 кадров (см. лог VPS)";
            notifyStatus();
            reportEvent("error", "uvc-all-modes-failed", "dev=" + uvcDevName + " hw=" + Build.HARDWARE);
            if (SOURCE_AUTO.equals(sourceMode)) {
                uvcActive = false;
                startPhoneCamera();
            }
        }
    }

    private void reopenUvcForSize(UsbDevice device, Size targetSize) {
        if (released || cameraHelper == null) return;
        UsbDevice targetDev = (device != null) ? device : currentUsbDevice;
        if (targetDev == null) return;

        stopUvcTimersOnly();
        uvcActive = false;
        uvcSwitchingMode = true;
        uvcReopenPreserveState = true;
        uvcPendingReopenSize = targetSize;

        boolean opened = false;
        try { opened = cameraHelper.isCameraOpened(); } catch (Throwable ignore) {}
        if (opened) {
            try {
                cameraHelper.stopPreview();
                cameraHelper.closeCamera();
            } catch (Throwable ignore) {}
        }

        final int reopenGen = uvcSessionGen;
        mainHandler.postDelayed(() -> {
            if (released || cameraHelper == null || reopenGen != uvcSessionGen) return;
            UsbDevice d = (currentUsbDevice != null) ? currentUsbDevice : targetDev;
            uvcSelectInFlight = true;
            try {
                cameraHelper.selectDevice(d);
            } catch (Throwable t) {
                uvcSelectInFlight = false;
                Log.e(TAG, "selectDevice reopen failed", t);
            }
        }, opened ? 550 : 180);

        uvcReopenWatchdogRunnable = () -> {
            if (released || reopenGen != uvcSessionGen || !uvcSwitchingMode) return;
            uvcSelectInFlight = false;
            uvcSwitchingMode = false;
            uvcReopenPreserveState = false;
            uvcPendingReopenSize = null;
            reportEvent("warn", "uvc-reopen-timeout",
                    "idx=" + uvcCandidateIndex + "/" + uvcCandidates.size() + " quirks=" + uvcCurrentQuirks);
            advanceOrFlipUvc(targetDev, uvcCandidateIndex);
        };
        mainHandler.postDelayed(uvcReopenWatchdogRunnable, 4000);
    }

    private void cancelUvcReopenWatchdog() {
        if (uvcReopenWatchdogRunnable != null) {
            mainHandler.removeCallbacks(uvcReopenWatchdogRunnable);
            uvcReopenWatchdogRunnable = null;
        }
    }

    private void onUvcStreamConfirmed(int w, int h) {
        reportEvent("info", "uvc-first-frame",
                "dev=" + uvcDevName + " " + w + "x" + h
                        + (uvcCurrentMjpeg ? "M" : "Y") + " pipe=NV21 quirks=" + uvcCurrentQuirks);
        mainHandler.post(() -> {
            if (released || !uvcActive) return;
            applyOptimalUvcControls();
            cameraStatus = uvcDevName + ": " + w + "×" + h + " (NV21 • OK)";
            notifyStatus();
            maybeSendOrientationTelemetry(true);
        });
    }

    private void applyOptimalUvcControls() {
        try {
            UVCControl ctrl = getActiveUvcControl();
            if (ctrl == null) return;
            try { ctrl.updateCameraParams(); } catch (Throwable ignore) {}
            StringBuilder info = new StringBuilder();
            try {
                if (ctrl.isPowerlineFrequencyEnable()) {
                    // 1 = 50 Hz anti-flicker (RU/EU indoor mains lighting)
                    ctrl.setPowerlineFrequency(1);
                    info.append("pl=50Hz ");
                }
            } catch (Throwable ignore) {}
            try {
                if (ctrl.isAutoExposurePriorityEnable()) {
                    // 0 = constant framerate (prevents low-light FPS halving 30->15)
                    ctrl.setAutoExposurePriority(0);
                    info.append("aePrio=0 ");
                }
            } catch (Throwable ignore) {}
            try {
                if (ctrl.isFocusAutoEnable()) {
                    ctrl.setFocusAuto(true);
                    info.append("af=1 ");
                }
            } catch (Throwable ignore) {}
            try {
                if (ctrl.isSharpnessEnable()) {
                    int curSharp = ctrl.getSharpnessPercent();
                    info.append("sharp=").append(curSharp);
                    if (curSharp >= 0 && curSharp < 55) {
                        ctrl.setSharpnessPercent(60);
                        info.append("->60");
                    }
                    info.append(" ");
                }
            } catch (Throwable ignore) {}
            if ("monitor".equals(uvcCtrlPreset) || "paper".equals(uvcCtrlPreset)) {
                applyUvcPresetInternal(ctrl, uvcCtrlPreset);
                info.append("preset=").append(uvcCtrlPreset).append(" ");
            }
            if (info.length() > 0) {
                reportEvent("info", "uvc-ctrl", info.toString().trim());
            }
            publishUvcControlState(ctrl);
        } catch (Throwable t) {
            Log.w(TAG, "applyOptimalUvcControls failed", t);
        }
    }

    private UVCControl getActiveUvcControl() {
        try {
            if (cameraHelper == null || !cameraHelper.isCameraOpened()) return null;
            if (cameraHelper instanceof CameraHelper) {
                return ((CameraHelper) cameraHelper).getUVCControl();
            }
        } catch (Throwable ignore) {}
        return null;
    }

    private static int expPctToRaw(int pct, int[] lim) {
        int clamped = Math.max(0, Math.min(100, pct));
        int min = (lim != null && lim.length >= 2 && lim[0] > 0) ? lim[0] : 1;
        int rawMax = (lim != null && lim.length >= 2 && lim[1] > min) ? lim[1] : 2500;
        // Cap log scale upper bound at 2500 (250ms) so 0-100% stays finely usable for monitors & rooms
        int max = Math.min(rawMax, 2500);
        if (max <= min) return min;
        double val = min * Math.pow((double) max / (double) min, clamped / 100.0);
        return Math.max(min, Math.min(rawMax, (int) Math.round(val)));
    }

    private static int expRawToPct(int raw, int[] lim) {
        int min = (lim != null && lim.length >= 2 && lim[0] > 0) ? lim[0] : 1;
        int rawMax = (lim != null && lim.length >= 2 && lim[1] > min) ? lim[1] : 2500;
        int max = Math.min(rawMax, 2500);
        if (max <= min) return 50;
        int v = Math.max(min, Math.min(max, raw));
        double pct = 100.0 * Math.log((double) v / (double) min) / Math.log((double) max / (double) min);
        return Math.max(0, Math.min(100, (int) Math.round(pct)));
    }

    private void setExposureAutoRobust(UVCControl ctrl, boolean auto) {
        if (!ctrl.isAutoExposureModeEnable()) return;
        try {
            ctrl.setExposureTimeAuto(auto);
        } catch (Throwable ignore) {}
        try {
            if (auto && !ctrl.isExposureTimeAuto()) {
                try { ctrl.resetAutoExposureMode(); } catch (Throwable ignore) {}
                if (!ctrl.isExposureTimeAuto()) {
                    ctrl.setAutoExposureMode(UVCControl.UVC_AUTO_EXPOSURE_MODE_APERTURE_PRIORITY);
                }
                if (!ctrl.isExposureTimeAuto()) {
                    ctrl.setAutoExposureMode(UVCControl.UVC_AUTO_EXPOSURE_MODE_AUTO);
                }
            } else if (!auto && ctrl.isExposureTimeAuto()) {
                ctrl.setAutoExposureMode(UVCControl.UVC_AUTO_EXPOSURE_MODE_MANUAL);
            }
        } catch (Throwable ignore) {}
    }

    private void applyUvcPresetInternal(UVCControl ctrl, String preset) {
        if ("monitor".equals(preset)) {
            // Anti-glare preset for bright PC monitors: prevents blown-out white screen (#FFFFFF)
            try {
                if (ctrl.isBacklightCompEnable()) ctrl.setBacklightComp(0);
            } catch (Throwable ignore) {}
            try {
                if (ctrl.isContrastAutoEnable()) ctrl.setContrastAuto(false);
            } catch (Throwable ignore) {}
            boolean manualExpApplied = false;
            try {
                if (ctrl.isAutoExposureModeEnable() && ctrl.isExposureTimeAbsoluteEnable()) {
                    int[] lim = ctrl.updateExposureTimeAbsoluteLimit();
                    setExposureAutoRobust(ctrl, false);
                    if (!ctrl.isExposureTimeAuto()) {
                        ctrl.setExposureTimeAbsolute(expPctToRaw(22, lim));
                        manualExpApplied = true;
                    }
                }
            } catch (Throwable ignore) {}
            try {
                if (ctrl.isGainEnable()) {
                    ctrl.updateGainLimit();
                    ctrl.setGainPercent(manualExpApplied ? 10 : 5);
                }
            } catch (Throwable ignore) {}
            try {
                if (ctrl.isBrightnessEnable()) {
                    ctrl.updateBrightnessLimit();
                    ctrl.setBrightnessPercent(manualExpApplied ? 38 : 22);
                }
            } catch (Throwable ignore) {}
            try {
                if (ctrl.isContrastEnable()) {
                    ctrl.updateContrastLimit();
                    ctrl.setContrastPercent(62);
                }
            } catch (Throwable ignore) {}
            try {
                if (ctrl.isGammaEnable()) {
                    ctrl.updateGammaLimit();
                    ctrl.setGammaPercent(35);
                }
            } catch (Throwable ignore) {}
            try {
                if (ctrl.isSharpnessEnable()) {
                    ctrl.updateSharpnessLimit();
                    ctrl.setSharpnessPercent(72);
                }
            } catch (Throwable ignore) {}
        } else if ("paper".equals(preset)) {
            // High-clarity preset for paper/whiteboard under room lighting
            try {
                if (ctrl.isBacklightCompEnable()) ctrl.setBacklightComp(0);
            } catch (Throwable ignore) {}
            setExposureAutoRobust(ctrl, true);
            try {
                if (ctrl.isAutoExposurePriorityEnable()) ctrl.setAutoExposurePriority(0);
            } catch (Throwable ignore) {}
            try {
                if (ctrl.isBrightnessEnable()) {
                    ctrl.updateBrightnessLimit();
                    ctrl.setBrightnessPercent(48);
                }
            } catch (Throwable ignore) {}
            try {
                if (ctrl.isContrastEnable()) {
                    ctrl.updateContrastLimit();
                    ctrl.setContrastPercent(68);
                }
            } catch (Throwable ignore) {}
            try {
                if (ctrl.isSharpnessEnable()) {
                    ctrl.updateSharpnessLimit();
                    ctrl.setSharpnessPercent(78);
                }
            } catch (Throwable ignore) {}
        } else {
            // Standard Auto reset
            setExposureAutoRobust(ctrl, true);
            try { if (ctrl.isAutoExposurePriorityEnable()) ctrl.setAutoExposurePriority(0); } catch (Throwable ignore) {}
            try { if (ctrl.isPowerlineFrequencyEnable()) ctrl.setPowerlineFrequency(1); } catch (Throwable ignore) {}
            try { if (ctrl.isBrightnessEnable()) ctrl.resetBrightness(); } catch (Throwable ignore) {}
            try { if (ctrl.isContrastEnable()) ctrl.resetContrast(); } catch (Throwable ignore) {}
            try { if (ctrl.isGainEnable()) ctrl.resetGain(); } catch (Throwable ignore) {}
            try { if (ctrl.isGammaEnable()) ctrl.resetGamma(); } catch (Throwable ignore) {}
            try { if (ctrl.isBacklightCompEnable()) ctrl.resetBacklightComp(); } catch (Throwable ignore) {}
            try {
                if (ctrl.isSharpnessEnable()) {
                    ctrl.updateSharpnessLimit();
                    ctrl.setSharpnessPercent(60);
                }
            } catch (Throwable ignore) {}
        }
    }

    public void applyUvcControlCommand(final JSONObject cmd) {
        if (cmd == null) return;
        mainHandler.post(() -> {
            if (released) return;
            UVCControl ctrl = getActiveUvcControl();
            if (ctrl == null) return;
            try { ctrl.updateCameraParams(); } catch (Throwable ignore) {}
            try {
                String preset = cmd.optString("preset", "");
                if (!preset.isEmpty()) {
                    uvcCtrlPreset = preset;
                    applyUvcPresetInternal(ctrl, preset);
                    reportEvent("info", "uvc-ctrl-preset", "preset=" + preset);
                } else {
                    uvcCtrlPreset = "custom";
                    if (cmd.has("ae")) {
                        setExposureAutoRobust(ctrl, cmd.optBoolean("ae", true));
                    }
                    if (cmd.has("expPct") && ctrl.isExposureTimeAbsoluteEnable()) {
                        int[] lim = ctrl.updateExposureTimeAbsoluteLimit();
                        setExposureAutoRobust(ctrl, false);
                        ctrl.setExposureTimeAbsolute(expPctToRaw(cmd.optInt("expPct", 30), lim));
                    }
                    if (cmd.has("brightPct") && ctrl.isBrightnessEnable()) {
                        ctrl.updateBrightnessLimit();
                        ctrl.setBrightnessPercent(Math.max(0, Math.min(100, cmd.optInt("brightPct", 50))));
                    }
                    if (cmd.has("contrastPct") && ctrl.isContrastEnable()) {
                        ctrl.updateContrastLimit();
                        ctrl.setContrastPercent(Math.max(0, Math.min(100, cmd.optInt("contrastPct", 50))));
                    }
                    if (cmd.has("gainPct") && ctrl.isGainEnable()) {
                        ctrl.updateGainLimit();
                        ctrl.setGainPercent(Math.max(0, Math.min(100, cmd.optInt("gainPct", 20))));
                    }
                    if (cmd.has("sharpPct") && ctrl.isSharpnessEnable()) {
                        ctrl.updateSharpnessLimit();
                        ctrl.setSharpnessPercent(Math.max(0, Math.min(100, cmd.optInt("sharpPct", 60))));
                    }
                    if (cmd.has("blc") && ctrl.isBacklightCompEnable()) {
                        ctrl.setBacklightComp(cmd.optInt("blc", 0));
                    }
                }
                publishUvcControlState(ctrl);
            } catch (Throwable t) {
                Log.w(TAG, "applyUvcControlCommand failed", t);
            }
        });
    }

    private void publishUvcControlState(UVCControl ctrl) {
        if (ctrl == null) return;
        try {
            JSONObject st = new JSONObject();
            st.put("t", "uvc_ctrl");
            st.put("preset", uvcCtrlPreset);
            boolean expSup = ctrl.isExposureTimeAbsoluteEnable() && ctrl.isAutoExposureModeEnable();
            st.put("expSup", expSup);
            if (expSup) {
                int[] lim = ctrl.updateExposureTimeAbsoluteLimit();
                st.put("ae", ctrl.isExposureTimeAuto());
                st.put("expPct", expRawToPct(ctrl.getExposureTimeAbsolute(), lim));
            }
            boolean bSup = ctrl.isBrightnessEnable();
            st.put("brightSup", bSup);
            if (bSup) st.put("brightPct", Math.max(0, Math.min(100, ctrl.getBrightnessPercent())));

            boolean cSup = ctrl.isContrastEnable();
            st.put("contrastSup", cSup);
            if (cSup) {
                ctrl.updateContrastLimit();
                st.put("contrastPct", Math.max(0, Math.min(100, ctrl.getContrastPercent())));
            }

            boolean gSup = ctrl.isGainEnable();
            st.put("gainSup", gSup);
            if (gSup) st.put("gainPct", Math.max(0, Math.min(100, ctrl.getGainPercent())));

            boolean sSup = ctrl.isSharpnessEnable();
            st.put("sharpSup", sSup);
            if (sSup) st.put("sharpPct", Math.max(0, Math.min(100, ctrl.getSharpnessPercent())));

            boolean blcSup = ctrl.isBacklightCompEnable();
            st.put("blcSup", blcSup);
            if (blcSup) st.put("blc", ctrl.getBacklightComp());

            lastUvcCtrlJson = st.toString();
            sendRawTelemetry(lastUvcCtrlJson);
        } catch (Throwable t) {
            Log.w(TAG, "publishUvcControlState failed", t);
        }
    }

    private void sendRawTelemetry(String json) {
        DataChannel ch = telemetryChannel;
        if (released || ch == null || ch.state() != DataChannel.State.OPEN || json == null) return;
        try {
            byte[] bytes = json.getBytes(StandardCharsets.UTF_8);
            ch.send(new DataChannel.Buffer(ByteBuffer.wrap(bytes), false));
        } catch (Throwable ignore) {}
    }

    private int[] resolveNv21Dims(int byteCount, int expectedW, int expectedH) {
        if (expectedW > 0 && expectedH > 0 && byteCount == expectedW * expectedH * 3 / 2) {
            return new int[]{expectedW, expectedH};
        }
        try {
            Size cur = cameraHelper != null ? cameraHelper.getPreviewSize() : null;
            if (cur != null && cur.width > 0 && cur.height > 0 && byteCount == cur.width * cur.height * 3 / 2) {
                return new int[]{cur.width, cur.height};
            }
        } catch (Throwable ignore) {}
        int[][] common = {
                {1920, 1080}, {1280, 960}, {1280, 720}, {1024, 768},
                {800, 600}, {752, 416}, {640, 480}, {640, 360}, {320, 240}
        };
        for (int[] wh : common) {
            if (byteCount == wh[0] * wh[1] * 3 / 2) {
                return wh;
            }
        }
        if (expectedW > 0 && expectedH > 0 && byteCount > expectedW * expectedH * 3 / 2) {
            return new int[]{expectedW, expectedH};
        }
        return null;
    }

    private byte[] acquireNv21Buffer(int need) {
        byte[] buf;
        while ((buf = nv21BufferPool.poll()) != null) {
            if (buf.length == need) {
                return buf;
            }
        }
        return new byte[need];
    }

    private void recycleNv21Buffer(byte[] buf) {
        if (buf != null && !released && nv21BufferPool.size() < 4) {
            nv21BufferPool.offer(buf);
        }
    }

    public void switchUvcMode(final int reqW, final int reqH, final boolean preferMjpeg) {
        mainHandler.post(() -> {
            if (released || cameraHelper == null || currentUsbDevice == null || reqW <= 0 || reqH <= 0) return;
            if (uvcSwitchingMode) {
                Log.i(TAG, "Ignoring concurrent switchUvcMode while reopen is in flight");
                return;
            }
            int wantType = preferMjpeg ? UVCCamera.UVC_VS_FRAME_MJPEG : UVCCamera.UVC_VS_FRAME_UNCOMPRESSED;
            Size best = null;
            long bestDiff = Long.MAX_VALUE;
            for (Size s : uvcAllSupportedSizes) {
                if (s == null || s.width <= 0 || s.height <= 0) continue;
                if (s.type != wantType) continue;
                if (s.width == reqW && s.height == reqH) {
                    if (best == null || s.fps > best.fps) best = s;
                    bestDiff = 0;
                } else if (bestDiff > 0) {
                    long diff = Math.abs((long) s.width * s.height - (long) reqW * reqH)
                            + Math.abs(s.width - reqW) * 100L;
                    if (diff < bestDiff) {
                        bestDiff = diff;
                        best = s;
                    }
                }
            }
            if (best == null) {
                reportEvent("warn", "usb-mode-not-found", reqW + "x" + reqH + (preferMjpeg ? "M" : "Y"));
                return;
            }
            int foundIdx = -1;
            for (int i = 0; i < uvcCandidates.size(); i++) {
                Size ex = uvcCandidates.get(i);
                if (ex.width == best.width && ex.height == best.height && ex.type == best.type) {
                    foundIdx = i;
                    break;
                }
            }
            if (foundIdx < 0) {
                if (uvcCandidates.size() >= 12) {
                    uvcCandidates.set(0, best);
                } else {
                    uvcCandidates.add(0, best);
                }
                foundIdx = 0;
            }
            uvcCandidateIndex = foundIdx;
            final Size target = best;
            final int targetIdx = foundIdx;
            boolean opened = false;
            Size cur = null;
            try {
                opened = cameraHelper.isCameraOpened();
                if (opened) cur = cameraHelper.getPreviewSize();
            } catch (Throwable ignore) {}

            reportEvent("info", "usb-mode-switch",
                    "to=" + target.width + "x" + target.height + "@" + target.fps
                            + (target.type == UVCCamera.UVC_VS_FRAME_MJPEG ? "M" : "Y"));
            cameraStatus = "USB: переключение на " + target.width + "×" + target.height
                    + "@" + target.fps + (target.type == UVCCamera.UVC_VS_FRAME_MJPEG ? " MJPEG..." : " YUYV...");
            notifyStatus();

            boolean formatChanged = (cur != null && cur.type != target.type);
            if (!opened || formatChanged) {
                reopenUvcForSize(currentUsbDevice, target);
            } else {
                stopUvcTimersOnly();
                final int swGen = uvcSessionGen;
                try { cameraHelper.stopPreview(); } catch (Throwable ignore) {}
                mainHandler.postDelayed(() -> {
                    if (!released && cameraHelper != null && swGen == uvcSessionGen) {
                        startUvcAttempt(currentUsbDevice, target, targetIdx);
                    }
                }, 380);
            }
        });
    }

    private List<Size> buildRankedUvcSizes(List<Size> sizes, Size defaultSize) {
        List<Size> mjpegList = new ArrayList<>();
        List<Size> yuyvByRes = new ArrayList<>();
        List<Size> yuyvByFps = new ArrayList<>();
        if (sizes != null) {
            for (Size s : sizes) {
                if (s == null || s.width <= 0 || s.height <= 0) continue;
                if (s.width > 1920 || s.height > 1080) continue;
                if (s.type == UVCCamera.UVC_VS_FRAME_MJPEG) {
                    mjpegList.add(s);
                } else {
                    yuyvByRes.add(s);
                    yuyvByFps.add(s);
                }
            }
        }
        Collections.sort(mjpegList, (a, b) -> Long.compare(scoreUvcSize(b), scoreUvcSize(a)));
        // Highest pixel resolution first for crisp text reading (1280x960 -> 1280x720 -> 1184x656 -> 960x544 -> 800x600 -> 640x480)
        Collections.sort(yuyvByRes, (a, b) -> {
            long pa = (long) a.width * a.height;
            long pb = (long) b.width * b.height;
            if (pb != pa) return Long.compare(pb, pa);
            return Integer.compare(b.fps, a.fps);
        });
        Collections.sort(yuyvByFps, (a, b) -> Long.compare(scoreUvcSize(b), scoreUvcSize(a)));

        List<Size> out = new ArrayList<>();
        // Highest-resolution >=25fps MJPEG first (1920x1080 -> 1280x960 -> 1280x720) for both current and new cameras
        for (Size s : mjpegList) {
            if (s.width >= 1280 && s.height >= 720) {
                addUniqueSizes(out, Collections.singletonList(s), 1);
                if (out.size() >= 3) break;
            }
        }
        if (defaultSize != null && defaultSize.width >= 1280 && defaultSize.height >= 720
                && defaultSize.type == UVCCamera.UVC_VS_FRAME_MJPEG) {
            addUniqueSizes(out, Collections.singletonList(defaultSize), 1);
        }
        // Fallback to guaranteed uncompressed YUYV (highest resolution first, then fastest)
        addUniqueSizes(out, yuyvByRes, 3);
        addUniqueSizes(out, yuyvByFps, 2);
        if (defaultSize != null && defaultSize.width > 0 && defaultSize.height > 0) {
            addUniqueSizes(out, Collections.singletonList(defaultSize), 1);
        }
        return out;
    }

    private void addUniqueSizes(List<Size> out, List<Size> src, int maxAdd) {
        int added = 0;
        for (Size s : src) {
            boolean dup = false;
            for (Size ex : out) {
                if (ex.width == s.width && ex.height == s.height && ex.type == s.type) {
                    dup = true;
                    break;
                }
            }
            if (!dup) {
                out.add(s);
                if (++added >= maxAdd) break;
            }
        }
    }

    private long scoreUvcSize(Size s) {
        long pixels = (long) s.width * s.height;
        int fps = s.fps > 0 ? s.fps : 30;
        long score = pixels;
        if (fps >= 25) score += 10_000_000L;
        if (s.width == 1920 && s.height == 1080) score += 5_000_000L;
        if (s.width == 1280 && s.height == 960) score += 4_500_000L;
        if (s.width == 1280 && s.height == 720) score += 4_000_000L;
        if (s.width == 640 && s.height == 480) score += 2_000_000L;
        return score;
    }

    private void stopUvcTimersOnly() {
        uvcSessionGen++;
        cancelUvcReopenWatchdog();
        if (uvcWatchdogRunnable != null) {
            mainHandler.removeCallbacks(uvcWatchdogRunnable);
            uvcWatchdogRunnable = null;
        }
        if (uvcFpsRunnable != null) {
            mainHandler.removeCallbacks(uvcFpsRunnable);
            uvcFpsRunnable = null;
        }
    }

    private void startPhoneCamera() {
        if (released || phoneCameraActive || videoSource == null || eglBase == null) return;
        if (!hasPermission(Manifest.permission.CAMERA)) {
            cameraStatus = "Нет разрешения на камеру телефона";
            notifyStatus();
            return;
        }
        try {
            Camera2Enumerator enumerator = new Camera2Enumerator(appContext);
            String[] names = enumerator.getDeviceNames();
            String selected = null;
            for (String name : names) {
                if (enumerator.isBackFacing(name)) {
                    selected = name;
                    break;
                }
            }
            if (selected == null && names.length > 0) {
                selected = names[0];
            }
            if (selected == null) {
                cameraStatus = "Камера телефона не найдена";
                notifyStatus();
                return;
            }

            CameraVideoCapturer.CameraEventsHandler eventsHandler = new CameraVideoCapturer.CameraEventsHandler() {
                @Override
                public void onCameraError(String err) {
                    Log.w(TAG, "Phone Camera2 error: " + err + " — scheduling recovery");
                    schedulePhoneCameraRecovery();
                }

                @Override
                public void onCameraDisconnected() {
                    Log.w(TAG, "Phone Camera2 disconnected (screen lock?) — scheduling recovery");
                    schedulePhoneCameraRecovery();
                }

                @Override
                public void onCameraFreezed(String err) {
                    Log.w(TAG, "Phone Camera2 frozen: " + err + " — scheduling recovery");
                    schedulePhoneCameraRecovery();
                }

                @Override public void onCameraOpening(String cameraName) {}
                @Override public void onFirstFrameAvailable() {}
                @Override public void onCameraClosed() {}
            };

            try {
                CameraManager cm = (CameraManager) appContext.getSystemService(Context.CAMERA_SERVICE);
                if (cm != null) {
                    Integer ori = cm.getCameraCharacteristics(selected).get(CameraCharacteristics.SENSOR_ORIENTATION);
                    if (ori != null) cameraSensorOrientation = ori;
                }
            } catch (Throwable ignore) {}

            phoneCapturer = enumerator.createCapturer(selected, eventsHandler);
            phoneSurfaceHelper = SurfaceTextureHelper.create("PhoneCapture", eglBase.getEglBaseContext());
            final CapturerObserver downstream = videoSource.getCapturerObserver();
            CapturerObserver trackingObserver = new CapturerObserver() {
                @Override
                public void onCapturerStarted(boolean success) {
                    downstream.onCapturerStarted(success);
                }

                @Override
                public void onCapturerStopped() {
                    downstream.onCapturerStopped();
                }

                @Override
                public void onFrameCaptured(VideoFrame frame) {
                    if (frame != null) {
                        int rot = frame.getRotation();
                        if (rot != lastPhoneFrameRotation) {
                            lastPhoneFrameRotation = rot;
                        }
                    }
                    downstream.onFrameCaptured(frame);
                }
            };
            phoneCapturer.initialize(phoneSurfaceHelper, appContext, trackingObserver);
            phoneCapturer.startCapture(1920, 1080, 30);
            phoneCameraActive = true;
            cameraStatus = "Камера телефона: 1920×1080@30";
            notifyStatus();
            Log.i(TAG, "Phone rear Camera2 started: 1920x1080@30");
        } catch (Throwable t) {
            Log.e(TAG, "Phone camera start error", t);
            cameraStatus = "Ошибка камеры: " + t.getMessage();
            notifyStatus();
        }
    }

    private void schedulePhoneCameraRecovery() {
        mainHandler.postDelayed(() -> {
            if (released || uvcActive) return;
            if (SOURCE_PHONE.equals(sourceMode) || SOURCE_AUTO.equals(sourceMode)) {
                stopPhoneCamera();
                startPhoneCamera();
            }
        }, 1800);
    }

    private void stopPhoneCamera() {
        phoneCameraActive = false;
        if (phoneCapturer != null) {
            try {
                phoneCapturer.stopCapture();
            } catch (Throwable ignore) {}
            try {
                phoneCapturer.dispose();
            } catch (Throwable ignore) {}
            phoneCapturer = null;
        }
        if (phoneSurfaceHelper != null) {
            try {
                phoneSurfaceHelper.dispose();
            } catch (Throwable ignore) {}
            phoneSurfaceHelper = null;
        }
    }

    // === WebRTC Signaling ===

    public void createOfferForMentor(final String mentorId, final boolean forceRelay, final boolean iceRestart) {
        if (released) return;
        try {
            signalingExecutor.execute(() -> createOfferForMentorOnExecutor(mentorId, forceRelay, iceRestart));
        } catch (Throwable ignore) {}
    }

    private void createOfferForMentorOnExecutor(final String mentorId, final boolean forceRelay, final boolean iceRestart) {
        if (released || factory == null) return;
        this.currentMentorId = mentorId;
        this.lastOfferForceRelay = forceRelay;
        this.fallbackEnabled = false;
        cancelIceRecovery();
        closePeerConnectionInternal();
        mainHandler.post(this::ensureAudioRoutingAlive);

        webrtcStatus = forceRelay ? "TURN: создание offer..." : "WebRTC: создание offer...";
        notifyStatus();

        List<PeerConnection.IceServer> iceServers = buildIceServers();
        PeerConnection.RTCConfiguration config = new PeerConnection.RTCConfiguration(iceServers);
        config.sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN;
        config.iceCandidatePoolSize = 8;
        config.continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY;
        config.tcpCandidatePolicy = PeerConnection.TcpCandidatePolicy.ENABLED;
        config.iceCheckMinInterval = 500;
        config.iceTransportsType = forceRelay
                ? PeerConnection.IceTransportsType.RELAY
                : PeerConnection.IceTransportsType.ALL;

        final PeerConnection[] pcHolder = new PeerConnection[1];
        PeerConnection created = factory.createPeerConnection(config, new PeerConnection.Observer() {
            @Override
            public void onSignalingChange(PeerConnection.SignalingState state) {}

            @Override
            public void onIceConnectionChange(PeerConnection.IceConnectionState state) {
                if (released || peerConnection == null || pcHolder[0] != peerConnection) return;
                Log.i(TAG, "ICE state: " + state);
                switch (state) {
                    case CONNECTED:
                    case COMPLETED:
                        iceConnected = true;
                        cancelIceRecovery();
                        webrtcStatus = forceRelay ? "WebRTC: TURN подключён" : "WebRTC: P2P подключён";
                        try {
                            signalingExecutor.execute(() -> {
                                if (!released && peerConnection == pcHolder[0]) {
                                    tuneVideoSenderForClarity(videoRtpSender);
                                }
                            });
                        } catch (Throwable ignore) {}
                        mainHandler.post(() -> ensureAudioRoutingAlive());
                        break;
                    case CHECKING:
                        webrtcStatus = "WebRTC: поиск маршрута...";
                        break;
                    case DISCONNECTED:
                        iceConnected = false;
                        webrtcStatus = "WebRTC: нестабильно...";
                        scheduleIceRecovery(pcHolder[0], 5500L);
                        break;
                    case FAILED:
                        iceConnected = false;
                        webrtcStatus = "WebRTC: сбой ICE (авто-повтор...)";
                        scheduleIceRecovery(pcHolder[0], 1800L);
                        break;
                    case CLOSED:
                        iceConnected = false;
                        cancelIceRecovery();
                        webrtcStatus = "WebRTC: закрыто";
                        break;
                    default:
                        break;
                }
                notifyStatus();
            }

            @Override
            public void onIceConnectionReceivingChange(boolean b) {}

            @Override
            public void onIceGatheringChange(PeerConnection.IceGatheringState state) {}

            @Override
            public void onIceCandidate(IceCandidate candidate) {
                if (released || peerConnection == null || pcHolder[0] != peerConnection) return;
                String targetMentor = currentMentorId;
                if (targetMentor != null && candidate != null) {
                    listener.onIceCandidate(
                            targetMentor,
                            candidate.sdp,
                            candidate.sdpMid,
                            candidate.sdpMLineIndex
                    );
                }
            }

            @Override
            public void onIceCandidatesRemoved(IceCandidate[] candidates) {}

            @Override
            public void onAddStream(MediaStream stream) {}

            @Override
            public void onRemoveStream(MediaStream stream) {}

            @Override
            public void onDataChannel(DataChannel dataChannel) {}

            @Override
            public void onRenegotiationNeeded() {}

            @Override
            public void onAddTrack(RtpReceiver receiver, MediaStream[] streams) {
                if (receiver != null && receiver.track() != null) {
                    Log.i(TAG, "Remote track received: " + receiver.track().kind());
                    receiver.track().setEnabled(true);
                    mainHandler.post(() -> ensureAudioRoutingAlive());
                }
            }
        });

        if (created == null) {
            webrtcStatus = "Ошибка создания PeerConnection";
            notifyStatus();
            return;
        }
        pcHolder[0] = created;
        peerConnection = created;

        List<String> streamIds = Collections.singletonList("mentorlink_stream");

        if (localVideoTrack != null) {
            videoRtpSender = created.addTrack(localVideoTrack, streamIds);
            tuneVideoSenderForClarity(videoRtpSender);
        }

        if (localAudioTrack != null && micEnabled) {
            created.addTrack(localAudioTrack, streamIds);
        } else {
            created.addTransceiver(
                    MediaStreamTrack.MediaType.MEDIA_TYPE_AUDIO,
                    new RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.RECV_ONLY)
            );
        }

        try {
            DataChannel.Init dcInit = new DataChannel.Init();
            dcInit.ordered = false;
            dcInit.maxRetransmits = 0;
            DataChannel dc = created.createDataChannel("telemetry", dcInit);
            if (dc != null) {
                telemetryChannel = dc;
                dc.registerObserver(new DataChannel.Observer() {
                    @Override public void onBufferedAmountChange(long l) {}
                    @Override public void onStateChange() {
                        if (dc == telemetryChannel && dc.state() == DataChannel.State.OPEN) {
                            maybeSendOrientationTelemetry(true);
                            if (lastUvcCtrlJson != null) {
                                sendRawTelemetry(lastUvcCtrlJson);
                            } else if (uvcActive) {
                                mainHandler.post(() -> {
                                    UVCControl ctrl = getActiveUvcControl();
                                    if (ctrl != null) publishUvcControlState(ctrl);
                                });
                            }
                        }
                    }
                    @Override public void onMessage(DataChannel.Buffer buffer) {}
                });
            }
        } catch (Throwable t) {
            Log.w(TAG, "Telemetry DataChannel init failed", t);
        }

        MediaConstraints sdpConstraints = new MediaConstraints();
        sdpConstraints.mandatory.add(new MediaConstraints.KeyValuePair("OfferToReceiveAudio", "true"));
        sdpConstraints.mandatory.add(new MediaConstraints.KeyValuePair("OfferToReceiveVideo", "false"));
        if (iceRestart) {
            sdpConstraints.mandatory.add(new MediaConstraints.KeyValuePair("IceRestart", "true"));
        }

        final PeerConnection pc = created;
        pc.createOffer(new SimpleSdpObserver() {
            @Override
            public void onCreateSuccess(final SessionDescription sdp) {
                try {
                    signalingExecutor.execute(() -> {
                        if (released || peerConnection != pc) return;
                        String boostedSdp = boostVideoBitrateInSdp(sdp.description, 2000, 5000, 15000);
                        SessionDescription tunedOffer = new SessionDescription(sdp.type, boostedSdp);
                        pc.setLocalDescription(new SimpleSdpObserver() {
                            @Override
                            public void onSetSuccess() {
                                if (!released && peerConnection == pc) {
                                    listener.onOfferCreated(mentorId, tunedOffer.type.canonicalForm(), tunedOffer.description, forceRelay);
                                }
                            }

                            @Override
                            public void onSetFailure(String err) {
                                Log.e(TAG, "setLocalDescription failed: " + err);
                            }
                        }, tunedOffer);
                    });
                } catch (Throwable ignore) {}
            }

            @Override
            public void onCreateFailure(String err) {
                Log.e(TAG, "createOffer failed: " + err);
                if (!released && peerConnection == pc) {
                    webrtcStatus = "Ошибка offer: " + err;
                    notifyStatus();
                }
            }
        }, sdpConstraints);
    }

    private void tuneVideoSenderForClarity(RtpSender sender) {
        if (sender == null) return;
        try {
            RtpParameters params = sender.getParameters();
            if (params == null) return;
            params.degradationPreference = RtpParameters.DegradationPreference.MAINTAIN_RESOLUTION;
            if (params.encodings != null) {
                for (RtpParameters.Encoding enc : params.encodings) {
                    enc.maxBitrateBps = 15_000_000;
                    enc.minBitrateBps = 2_000_000;
                    enc.maxFramerate = 30;
                    enc.scaleResolutionDownBy = 1.0;
                    enc.bitratePriority = 4.0;
                }
            }
            sender.setParameters(params);
        } catch (Throwable t) {
            Log.w(TAG, "tuneVideoSenderForClarity failed", t);
        }
    }

    private static String boostVideoBitrateInSdp(String sdp, int minKbps, int startKbps, int maxKbps) {
        if (sdp == null || sdp.isEmpty()) return sdp;
        try {
            String[] lines = sdp.split("\r\n");
            Set<String> videoPts = new HashSet<>();
            boolean inVideo = false;
            for (String line : lines) {
                if (line.startsWith("m=")) {
                    inVideo = line.startsWith("m=video ");
                } else if (inVideo && line.startsWith("a=rtpmap:")) {
                    int sp = line.indexOf(' ');
                    if (sp > 9) {
                        String pt = line.substring(9, sp);
                        String codec = line.substring(sp + 1).toUpperCase(Locale.US);
                        if (codec.startsWith("H264/") || codec.startsWith("VP8/")
                                || codec.startsWith("VP9/") || codec.startsWith("AV1/")) {
                            videoPts.add(pt);
                        }
                    }
                }
            }
            Set<String> fmtpSeen = new HashSet<>();
            inVideo = false;
            for (String line : lines) {
                if (line.startsWith("m=")) {
                    inVideo = line.startsWith("m=video ");
                } else if (inVideo && line.startsWith("a=fmtp:")) {
                    int sp = line.indexOf(' ');
                    if (sp > 7) {
                        fmtpSeen.add(line.substring(7, sp));
                    }
                }
            }
            String bitParams = "x-google-min-bitrate=" + minKbps
                    + ";x-google-start-bitrate=" + startKbps
                    + ";x-google-max-bitrate=" + maxKbps;
            StringBuilder out = new StringBuilder(sdp.length() + 512);
            inVideo = false;
            boolean bAsInserted = false;
            for (String line : lines) {
                if (line.startsWith("m=")) {
                    inVideo = line.startsWith("m=video ");
                    bAsInserted = false;
                    out.append(line).append("\r\n");
                    continue;
                }
                if (inVideo && line.startsWith("b=AS:")) {
                    if (!bAsInserted) {
                        out.append("b=AS:").append(maxKbps).append("\r\n");
                        bAsInserted = true;
                    }
                    continue;
                }
                if (inVideo && line.startsWith("c=IN ")) {
                    out.append(line).append("\r\n");
                    if (!bAsInserted) {
                        out.append("b=AS:").append(maxKbps).append("\r\n");
                        bAsInserted = true;
                    }
                    continue;
                }
                if (inVideo && line.startsWith("a=fmtp:")) {
                    int sp = line.indexOf(' ');
                    String pt = (sp > 7) ? line.substring(7, sp) : "";
                    if (videoPts.contains(pt) && !line.contains("x-google-min-bitrate")) {
                        out.append(line).append(";").append(bitParams).append("\r\n");
                        continue;
                    }
                }
                out.append(line).append("\r\n");
                if (inVideo && line.startsWith("a=rtpmap:")) {
                    int sp = line.indexOf(' ');
                    String pt = (sp > 9) ? line.substring(9, sp) : "";
                    if (videoPts.contains(pt) && !fmtpSeen.contains(pt)) {
                        out.append("a=fmtp:").append(pt).append(" ").append(bitParams).append("\r\n");
                        fmtpSeen.add(pt);
                    }
                }
            }
            return out.toString();
        } catch (Throwable t) {
            Log.w(TAG, "boostVideoBitrateInSdp failed", t);
            return sdp;
        }
    }

    public void handleRemoteAnswer(final String type, final String sdp) {
        if (released || sdp == null) return;
        try {
            signalingExecutor.execute(() -> {
                final PeerConnection pc = peerConnection;
                if (released || pc == null) return;
                String boostedRemoteSdp = boostVideoBitrateInSdp(sdp, 2000, 5000, 15000);
                SessionDescription remoteDesc = new SessionDescription(
                        SessionDescription.Type.fromCanonicalForm(type),
                        boostedRemoteSdp
                );
                pc.setRemoteDescription(new SimpleSdpObserver() {
                    @Override
                    public void onSetSuccess() {
                        try {
                            signalingExecutor.execute(() -> {
                                if (released || peerConnection != pc) return;
                                remoteDescriptionSet = true;
                                tuneVideoSenderForClarity(videoRtpSender);
                                for (IceCandidate c : pendingRemoteCandidates) {
                                    try {
                                        pc.addIceCandidate(c);
                                    } catch (Throwable ignore) {}
                                }
                                pendingRemoteCandidates.clear();
                            });
                        } catch (Throwable ignore) {}
                    }

                    @Override
                    public void onSetFailure(String err) {
                        Log.e(TAG, "setRemoteDescription failed: " + err);
                    }
                }, remoteDesc);
            });
        } catch (Throwable ignore) {}
    }

    public void handleRemoteIceCandidate(final String candidate, final String sdpMid, final int sdpMLineIndex) {
        if (released || candidate == null || candidate.isEmpty()) return;
        try {
            signalingExecutor.execute(() -> {
                if (released) return;
                IceCandidate ice = new IceCandidate(sdpMid, sdpMLineIndex, candidate);
                if (peerConnection != null && remoteDescriptionSet) {
                    try {
                        peerConnection.addIceCandidate(ice);
                    } catch (Throwable ignore) {}
                } else {
                    pendingRemoteCandidates.add(ice);
                }
            });
        } catch (Throwable ignore) {}
    }

    public void setFallbackEnabled(boolean enabled) {
        this.fallbackEnabled = enabled;
        if (enabled) {
            webrtcStatus = "HTTPS-резерв активен";
            notifyStatus();
        }
    }

    public void closePeerConnection() {
        try {
            signalingExecutor.execute(() -> {
                closePeerConnectionInternal();
                webrtcStatus = "Ожидание админки";
                notifyStatus();
            });
        } catch (Throwable ignore) {}
    }

    public boolean isConnected() {
        return iceConnected && peerConnection != null && !released;
    }

    private void closePeerConnectionInternal() {
        cancelIceRecovery();
        iceConnected = false;
        remoteDescriptionSet = false;
        pendingRemoteCandidates.clear();
        DataChannel dc = telemetryChannel;
        telemetryChannel = null;
        if (dc != null) {
            try { dc.close(); } catch (Throwable ignore) {}
            try { dc.dispose(); } catch (Throwable ignore) {}
        }
        PeerConnection pc = peerConnection;
        peerConnection = null;
        videoRtpSender = null;
        if (pc != null) {
            try {
                pc.close();
            } catch (Throwable ignore) {}
            try {
                pc.dispose();
            } catch (Throwable ignore) {}
        }
    }

    public void release() {
        released = true;
        fallbackEnabled = false;
        CountDownLatch latch = new CountDownLatch(1);
        try {
            signalingExecutor.execute(() -> {
                try {
                    closePeerConnectionInternal();
                } finally {
                    latch.countDown();
                }
            });
            latch.await(1500, TimeUnit.MILLISECONDS);
        } catch (Throwable ignore) {}
        signalingExecutor.shutdownNow();

        Runnable stopCameras = () -> {
            stopUvcTimersOnly();
            cancelIceRecovery();
            if (cameraHelper != null) {
                try {
                    cameraHelper.stopPreview();
                    cameraHelper.closeCamera();
                    cameraHelper.release();
                } catch (Throwable ignore) {}
                cameraHelper = null;
            }
            stopPhoneCamera();
        };
        if (Looper.myLooper() == Looper.getMainLooper()) {
            stopCameras.run();
        } else {
            CountDownLatch camLatch = new CountDownLatch(1);
            mainHandler.post(() -> {
                try {
                    stopCameras.run();
                } finally {
                    camLatch.countDown();
                }
            });
            try {
                camLatch.await(1500, TimeUnit.MILLISECONDS);
            } catch (Throwable ignore) {}
        }

        synchronized (this) {
            if (localVideoTrack != null) {
                try {
                    localVideoTrack.removeSink(fallbackSink);
                    localVideoTrack.dispose();
                } catch (Throwable ignore) {}
                localVideoTrack = null;
            }
            if (videoSource != null) {
                try { videoSource.dispose(); } catch (Throwable ignore) {}
                videoSource = null;
            }
            if (localAudioTrack != null) {
                try { localAudioTrack.dispose(); } catch (Throwable ignore) {}
                localAudioTrack = null;
            }
            if (audioSource != null) {
                try { audioSource.dispose(); } catch (Throwable ignore) {}
                audioSource = null;
            }
            if (factory != null) {
                try { factory.dispose(); } catch (Throwable ignore) {}
                factory = null;
            }
            if (eglBase != null) {
                try { eglBase.release(); } catch (Throwable ignore) {}
                eglBase = null;
            }
        }

        stopGravitySensor();
        restoreAudioRouting();
        nv21BufferPool.clear();
        bgExecutor.shutdownNow();
    }

    private List<PeerConnection.IceServer> buildIceServers() {
        List<PeerConnection.IceServer> list = new ArrayList<>();
        list.add(PeerConnection.IceServer.builder("stun:stun.cloudflare.com:3478").createIceServer());
        list.add(PeerConnection.IceServer.builder("stun:stun.l.google.com:19302").createIceServer());
        list.add(PeerConnection.IceServer.builder("stun:stun1.l.google.com:19302").createIceServer());
        list.add(PeerConnection.IceServer.builder("stun:stun2.l.google.com:19302").createIceServer());
        list.add(PeerConnection.IceServer.builder("turn:185.194.177.44:3478?transport=udp")
                .setUsername("mentorlink")
                .setPassword("mentorlink2026")
                .createIceServer());
        list.add(PeerConnection.IceServer.builder("turn:185.194.177.44:3478?transport=tcp")
                .setUsername("mentorlink")
                .setPassword("mentorlink2026")
                .createIceServer());
        return list;
    }

    private boolean hasPermission(String perm) {
        return ContextCompat.checkSelfPermission(appContext, perm) == PackageManager.PERMISSION_GRANTED;
    }

    private void cancelIceRecovery() {
        Runnable r = iceRecoveryRunnable;
        iceRecoveryRunnable = null;
        if (r != null) {
            mainHandler.removeCallbacks(r);
        }
    }

    private void scheduleIceRecovery(final PeerConnection targetPc, long delayMs) {
        cancelIceRecovery();
        iceRecoveryRunnable = () -> {
            if (released || targetPc == null || targetPc != peerConnection) return;
            String mentor = currentMentorId;
            if (mentor == null) return;
            long now = System.currentTimeMillis();
            if ((now - lastAutoIceRecoverMs) < 5000L) return;
            lastAutoIceRecoverMs = now;
            boolean nextRelay = !lastOfferForceRelay;
            Log.w(TAG, "Auto ICE recovery -> mentor=" + mentor + " nextRelay=" + nextRelay);
            listener.onIceRecoveryNeeded(mentor, nextRelay);
        };
        mainHandler.postDelayed(iceRecoveryRunnable, delayMs);
    }

    private void reportEvent(String level, String event, String detail) {
        try {
            listener.onTelemetryEvent(level, event, detail);
        } catch (Throwable ignore) {}
    }

    private void notifyStatus() {
        listener.onStatusChanged(cameraStatus, webrtcStatus, audioStatus);
    }

    private static byte[] i420ToNv21(VideoFrame.I420Buffer i420) {
        int width = i420.getWidth();
        int height = i420.getHeight();
        int ySize = width * height;
        int uvHeight = (height + 1) / 2;
        int uvWidth = (width + 1) / 2;
        byte[] nv21 = new byte[ySize + uvWidth * uvHeight * 2];

        ByteBuffer dataY = i420.getDataY();
        ByteBuffer dataU = i420.getDataU();
        ByteBuffer dataV = i420.getDataV();
        int strideY = i420.getStrideY();
        int strideU = i420.getStrideU();
        int strideV = i420.getStrideV();

        int dstPos = 0;
        for (int row = 0; row < height; row++) {
            dataY.position(row * strideY);
            dataY.get(nv21, dstPos, width);
            dstPos += width;
        }

        for (int row = 0; row < uvHeight; row++) {
            int rowU = row * strideU;
            int rowV = row * strideV;
            for (int col = 0; col < uvWidth; col++) {
                nv21[dstPos++] = dataV.get(rowV + col);
                nv21[dstPos++] = dataU.get(rowU + col);
            }
        }
        return nv21;
    }

    private abstract static class SimpleSdpObserver implements SdpObserver {
        @Override public void onCreateSuccess(SessionDescription sdp) {}
        @Override public void onSetSuccess() {}
        @Override public void onCreateFailure(String err) {}
        @Override public void onSetFailure(String err) {}
    }
}

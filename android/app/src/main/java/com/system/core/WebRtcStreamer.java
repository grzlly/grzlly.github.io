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
import android.view.Surface;

import androidx.core.content.ContextCompat;

import com.herohan.uvcapp.CameraException;
import com.herohan.uvcapp.CameraHelper;
import com.herohan.uvcapp.ICameraHelper;
import com.serenegiant.usb.Size;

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

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Low-latency WebRTC video/audio streamer for generic Android devices.
 * Works continuously with screen locked/off: holds AudioFocus (VOICE_COMMUNICATION),
 * auto-restores Bluetooth SCO/BLE earbud routing on screen-off or reconnect,
 * and auto-recovers Camera2 / USB UVC streams.
 */
public class WebRtcStreamer {

    private static final String TAG = "WebRtcStreamer";

    public static final String SOURCE_AUTO = "auto";
    public static final String SOURCE_USB = "usb";
    public static final String SOURCE_PHONE = "phone";

    private static final int UVC_VS_FRAME_MJPEG = 7;

    public interface Listener {
        void onOfferCreated(String mentorId, String type, String sdp, boolean forceRelay);
        void onIceCandidate(String mentorId, String candidate, String sdpMid, int sdpMLineIndex);
        void onFallbackFrame(String dataUri, int width, int height);
        void onStatusChanged(String cameraStatus, String webrtcStatus, String audioStatus);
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
    private VideoSource videoSource;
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

    // USB UVC capture
    private ICameraHelper cameraHelper;
    private SurfaceTextureHelper uvcSurfaceHelper;
    private Surface uvcSurface;
    private volatile boolean uvcActive = false;
    private UsbDevice currentUsbDevice;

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
                "{\"t\":\"ori\",\"src\":\"%s\",\"deg\":%.1f,\"flat\":%s}",
                src, deg, phoneFlat ? "true" : "false");
        try {
            byte[] bytes = msg.getBytes(StandardCharsets.UTF_8);
            ch.send(new DataChannel.Buffer(ByteBuffer.wrap(bytes), false));
        } catch (Throwable ignore) {}
    }

    private void initWebRtcFactory() {
        if (factory != null) return;

        PeerConnectionFactory.InitializationOptions initOptions =
                PeerConnectionFactory.InitializationOptions.builder(appContext)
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
            videoSource = factory.createVideoSource(false);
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

    /**
     * Reinforces MODE_IN_COMMUNICATION + Bluetooth SCO/BLE earbud routing.
     * Safe to call repeatedly on screen-off, BT reconnect, or watchdog tick.
     */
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
                    cameraStatus = "USB: запрос доступа...";
                    notifyStatus();
                    if (cameraHelper != null) {
                        cameraHelper.selectDevice(device);
                    }
                }

                @Override
                public void onDeviceOpen(UsbDevice device, boolean isFirstOpen) {
                    Log.i(TAG, "USB device opened: " + device.getDeviceName());
                    cameraStatus = "USB: открытие сенсора...";
                    notifyStatus();
                    if (cameraHelper != null) {
                        cameraHelper.openCamera();
                    }
                }

                @Override
                public void onCameraOpen(UsbDevice device) {
                    Log.i(TAG, "USB camera opened!");
                    stopPhoneCamera();
                    openUvcStreamToWebRtc(device);
                }

                @Override
                public void onCameraClose(UsbDevice device) {
                    Log.i(TAG, "USB camera closed");
                    stopUvcSurface();
                    uvcActive = false;
                    if (!released && SOURCE_AUTO.equals(sourceMode)) {
                        startPhoneCamera();
                    } else {
                        cameraStatus = "USB: камера закрыта";
                        notifyStatus();
                    }
                }

                @Override
                public void onDeviceClose(UsbDevice device) {
                    Log.i(TAG, "USB device closed");
                }

                @Override
                public void onDetach(UsbDevice device) {
                    Log.i(TAG, "USB camera detached");
                    stopUvcSurface();
                    uvcActive = false;
                    currentUsbDevice = null;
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
                    cameraStatus = "USB: нет разрешения";
                    notifyStatus();
                    if (!released && SOURCE_AUTO.equals(sourceMode)) {
                        startPhoneCamera();
                    }
                }

                @Override
                public void onError(UsbDevice device, CameraException e) {
                    Log.e(TAG, "USB camera error: " + e.getMessage(), e);
                    cameraStatus = "USB ошибка: " + e.getMessage();
                    notifyStatus();
                    if (!released && SOURCE_AUTO.equals(sourceMode) && !uvcActive) {
                        startPhoneCamera();
                    }
                }
            });

            mainHandler.postDelayed(() -> {
                if (released || cameraHelper == null || uvcActive) return;
                try {
                    List<UsbDevice> list = cameraHelper.getDeviceList();
                    if (list != null && !list.isEmpty()) {
                        UsbDevice dev = list.get(0);
                        currentUsbDevice = dev;
                        cameraHelper.selectDevice(dev);
                    }
                } catch (Throwable t) {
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
            Size chosen = chooseBestUvcSize(cameraHelper.getSupportedSizeList());
            if (chosen != null) {
                cameraHelper.setPreviewSize(chosen);
            } else {
                chosen = cameraHelper.getPreviewSize();
            }

            final int w = (chosen != null && chosen.width > 0) ? chosen.width : 1280;
            final int h = (chosen != null && chosen.height > 0) ? chosen.height : 720;
            final int fps = (chosen != null && chosen.fps > 0) ? chosen.fps : 30;
            final boolean isMjpeg = (chosen != null && chosen.type == UVC_VS_FRAME_MJPEG);

            stopUvcSurface();
            uvcSurfaceHelper = SurfaceTextureHelper.create("UVCCapture", eglBase.getEglBaseContext());
            uvcSurfaceHelper.setTextureSize(w, h);
            uvcSurface = new Surface(uvcSurfaceHelper.getSurfaceTexture());

            videoSource.getCapturerObserver().onCapturerStarted(true);
            uvcSurfaceHelper.startListening(frame -> {
                if (!released && videoSource != null) {
                    videoSource.getCapturerObserver().onFrameCaptured(frame);
                }
            });

            cameraHelper.startPreview();
            cameraHelper.addSurface(uvcSurface, false);

            uvcActive = true;
            String devName = device.getProductName();
            if (devName == null || devName.trim().isEmpty()) devName = "USB UVC";
            cameraStatus = devName + ": " + w + "×" + h + "@" + fps + (isMjpeg ? " MJPEG" : "");
            notifyStatus();
            Log.i(TAG, "UVC streaming started: " + cameraStatus);
        } catch (Throwable t) {
            Log.e(TAG, "Failed to start UVC stream", t);
            cameraStatus = "USB ошибка запуска: " + t.getMessage();
            notifyStatus();
            if (SOURCE_AUTO.equals(sourceMode)) {
                startPhoneCamera();
            }
        }
    }

    private Size chooseBestUvcSize(List<Size> sizes) {
        if (sizes == null || sizes.isEmpty()) return null;

        Size best = null;
        long bestScore = -1;

        for (Size s : sizes) {
            if (s == null || s.width <= 0 || s.height <= 0) continue;
            if (s.width > 1920 || s.height > 1080) continue;

            long pixels = (long) s.width * s.height;
            boolean isMjpeg = (s.type == UVC_VS_FRAME_MJPEG);
            int fps = s.fps > 0 ? s.fps : 30;

            long score = pixels;
            if (isMjpeg) score += 50_000_000L;
            if (fps >= 25) score += 10_000_000L;
            if (s.width == 1920 && s.height == 1080) score += 5_000_000L;
            if (s.width == 1280 && s.height == 720) score += 2_000_000L;

            if (score > bestScore) {
                bestScore = score;
                best = s;
            }
        }
        return best;
    }

    private void stopUvcSurface() {
        try {
            if (cameraHelper != null && uvcSurface != null) {
                cameraHelper.removeSurface(uvcSurface);
            }
        } catch (Throwable ignore) {}
        try {
            if (uvcSurfaceHelper != null) {
                uvcSurfaceHelper.stopListening();
            }
        } catch (Throwable ignore) {}
        try {
            if (uvcSurface != null) {
                uvcSurface.release();
                uvcSurface = null;
            }
        } catch (Throwable ignore) {}
        try {
            if (uvcSurfaceHelper != null) {
                uvcSurfaceHelper.dispose();
                uvcSurfaceHelper = null;
            }
        } catch (Throwable ignore) {}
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
        closePeerConnectionInternal();
        mainHandler.post(this::ensureAudioRoutingAlive);

        webrtcStatus = forceRelay ? "TURN: создание offer..." : "WebRTC: создание offer...";
        notifyStatus();

        List<PeerConnection.IceServer> iceServers = buildIceServers();
        PeerConnection.RTCConfiguration config = new PeerConnection.RTCConfiguration(iceServers);
        config.sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN;
        config.iceCandidatePoolSize = 8;
        config.continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY;
        config.iceTransportsType = forceRelay
                ? PeerConnection.IceTransportsType.RELAY
                : PeerConnection.IceTransportsType.ALL;

        final PeerConnection[] pcHolder = new PeerConnection[1];
        PeerConnection created = factory.createPeerConnection(config, new PeerConnection.Observer() {
            @Override
            public void onSignalingChange(PeerConnection.SignalingState state) {}

            @Override
            public void onIceConnectionChange(PeerConnection.IceConnectionState state) {
                if (released || pcHolder[0] != peerConnection) return;
                Log.i(TAG, "ICE state: " + state);
                switch (state) {
                    case CONNECTED:
                    case COMPLETED:
                        iceConnected = true;
                        webrtcStatus = forceRelay ? "WebRTC: TURN подключён" : "WebRTC: P2P подключён";
                        mainHandler.post(() -> ensureAudioRoutingAlive());
                        break;
                    case CHECKING:
                        webrtcStatus = "WebRTC: поиск маршрута...";
                        break;
                    case DISCONNECTED:
                        webrtcStatus = "WebRTC: нестабильно...";
                        break;
                    case FAILED:
                        iceConnected = false;
                        webrtcStatus = "WebRTC: сбой ICE (ждём повтор)";
                        break;
                    case CLOSED:
                        iceConnected = false;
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
                if (released || pcHolder[0] != peerConnection) return;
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
            RtpSender videoSender = created.addTrack(localVideoTrack, streamIds);
            tuneVideoSenderForClarity(videoSender);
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
                        pc.setLocalDescription(new SimpleSdpObserver() {
                            @Override
                            public void onSetSuccess() {
                                if (!released && peerConnection == pc) {
                                    listener.onOfferCreated(mentorId, sdp.type.canonicalForm(), sdp.description, forceRelay);
                                }
                            }

                            @Override
                            public void onSetFailure(String err) {
                                Log.e(TAG, "setLocalDescription failed: " + err);
                            }
                        }, sdp);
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
                    enc.maxBitrateBps = 8_000_000;
                    enc.minBitrateBps = 2_000_000;
                    enc.maxFramerate = 60;
                    enc.scaleResolutionDownBy = 1.0;
                }
            }
            sender.setParameters(params);
        } catch (Throwable t) {
            Log.w(TAG, "tuneVideoSenderForClarity failed", t);
        }
    }

    public void handleRemoteAnswer(final String type, final String sdp) {
        if (released || sdp == null) return;
        try {
            signalingExecutor.execute(() -> {
                final PeerConnection pc = peerConnection;
                if (released || pc == null) return;
                SessionDescription remoteDesc = new SessionDescription(
                        SessionDescription.Type.fromCanonicalForm(type),
                        sdp
                );
                pc.setRemoteDescription(new SimpleSdpObserver() {
                    @Override
                    public void onSetSuccess() {
                        try {
                            signalingExecutor.execute(() -> {
                                if (released || peerConnection != pc) return;
                                remoteDescriptionSet = true;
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

        mainHandler.post(() -> {
            stopUvcSurface();
            if (cameraHelper != null) {
                try {
                    cameraHelper.stopPreview();
                    cameraHelper.closeCamera();
                    cameraHelper.release();
                } catch (Throwable ignore) {}
                cameraHelper = null;
            }
            stopPhoneCamera();
        });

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

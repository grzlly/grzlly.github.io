package com.system.core;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.provider.Settings;
import android.view.View;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.RadioButton;
import android.widget.RadioGroup;
import android.widget.TextView;
import android.widget.Toast;

import androidx.annotation.NonNull;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

import java.io.File;
import java.util.ArrayList;
import java.util.List;

public class MainActivity extends AppCompatActivity {

    private static final int PERMISSION_REQUEST = 1001;

    private TextView tvTitle;
    private TextView tvStatus;
    private TextView tvCameraStatus;
    private TextView tvWebRtcStatus;
    private TextView tvAudioStatus;
    private TextView tvBatteryStatus;
    private TextView tvUpdateStatus;
    private RadioGroup rgSource;
    private RadioButton rbAuto;
    private RadioButton rbUsb;
    private RadioButton rbPhone;
    private CheckBox cbMic;
    private CheckBox cbTts;
    private Button btnInstallUpdate;
    private Button btnBatteryOpt;
    private Button btnBlackScreen;
    private Button btnStart;
    private Button btnStop;
    private View blackScreenOverlay;

    private boolean pendingStartAfterPerms = false;
    private long lastBlackTapMs = 0L;
    private File pendingUpdateApk = null;

    private final BroadcastReceiver statusReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            updateUI();
        }
    };

    private final AppUpdater.Callback updateCallback = (statusText, readyToInstall, apkFile) -> {
        if (tvUpdateStatus != null) {
            tvUpdateStatus.setText(statusText);
        }
        pendingUpdateApk = apkFile;
        if (btnInstallUpdate != null) {
            btnInstallUpdate.setVisibility(readyToInstall && apkFile != null ? View.VISIBLE : View.GONE);
        }
    };

    @SuppressLint("SetTextI18n")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        tvTitle = findViewById(R.id.tvTitle);
        tvStatus = findViewById(R.id.tvStatus);
        tvCameraStatus = findViewById(R.id.tvCameraStatus);
        tvWebRtcStatus = findViewById(R.id.tvWebRtcStatus);
        tvAudioStatus = findViewById(R.id.tvAudioStatus);
        tvBatteryStatus = findViewById(R.id.tvBatteryStatus);
        tvUpdateStatus = findViewById(R.id.tvUpdateStatus);
        rgSource = findViewById(R.id.rgSource);
        rbAuto = findViewById(R.id.rbAuto);
        rbUsb = findViewById(R.id.rbUsb);
        rbPhone = findViewById(R.id.rbPhone);
        cbMic = findViewById(R.id.cbMic);
        cbTts = findViewById(R.id.cbTts);
        btnInstallUpdate = findViewById(R.id.btnInstallUpdate);
        btnBatteryOpt = findViewById(R.id.btnBatteryOpt);
        btnBlackScreen = findViewById(R.id.btnBlackScreen);
        btnStart = findViewById(R.id.btnStart);
        btnStop = findViewById(R.id.btnStop);
        blackScreenOverlay = findViewById(R.id.blackScreenOverlay);

        tvTitle.setText("MentorLink Cam v" + AppUpdater.getCurrentVersionName(this));

        loadPrefs();

        btnInstallUpdate.setOnClickListener(v -> {
            if (pendingUpdateApk != null && pendingUpdateApk.exists()) {
                AppUpdater.triggerInstall(this, pendingUpdateApk, updateCallback, "новую версию");
            } else {
                AppUpdater.checkAndAutoUpdate(this, updateCallback);
            }
        });

        tvUpdateStatus.setOnClickListener(v -> AppUpdater.checkAndAutoUpdate(this, updateCallback));

        btnBatteryOpt.setOnClickListener(v -> requestIgnoreBatteryOptimization());

        btnBlackScreen.setOnClickListener(v -> enterBlackScreenMode());

        blackScreenOverlay.setOnClickListener(v -> {
            long now = System.currentTimeMillis();
            if (now - lastBlackTapMs < 450) {
                exitBlackScreenMode();
            } else {
                lastBlackTapMs = now;
            }
        });

        btnStart.setOnClickListener(v -> {
            savePrefs();
            if (!isIgnoringBatteryOptimizations()) {
                requestIgnoreBatteryOptimization();
            }
            if (ensurePermissions()) {
                startMentorService();
            } else {
                pendingStartAfterPerms = true;
            }
        });

        btnStop.setOnClickListener(v -> stopMentorService());

        updateUI();
        AppUpdater.checkAndAutoUpdate(this, updateCallback);
    }

    @Override
    protected void onStart() {
        super.onStart();
        IntentFilter filter = new IntentFilter(MentorService.ACTION_STATUS);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(statusReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
        } else {
            registerReceiver(statusReceiver, filter);
        }
        updateUI();
    }

    @Override
    protected void onResume() {
        super.onResume();
        updateUI();
    }

    @Override
    protected void onStop() {
        super.onStop();
        try {
            unregisterReceiver(statusReceiver);
        } catch (Throwable ignore) {}
    }

    private boolean isIgnoringBatteryOptimizations() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true;
        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        return pm != null && pm.isIgnoringBatteryOptimizations(getPackageName());
    }

    @SuppressLint("BatteryLife")
    private void requestIgnoreBatteryOptimization() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return;
        try {
            Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
            intent.setData(Uri.parse("package:" + getPackageName()));
            startActivity(intent);
        } catch (Throwable t) {
            try {
                startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
            } catch (Throwable ignore) {}
        }
    }

    private void enterBlackScreenMode() {
        blackScreenOverlay.setVisibility(View.VISIBLE);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        WindowManager.LayoutParams lp = getWindow().getAttributes();
        lp.screenBrightness = 0.01f;
        getWindow().setAttributes(lp);
        Toast.makeText(this, "Двойной тап по экрану — выйти", Toast.LENGTH_SHORT).show();
    }

    private void exitBlackScreenMode() {
        blackScreenOverlay.setVisibility(View.GONE);
        getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        WindowManager.LayoutParams lp = getWindow().getAttributes();
        lp.screenBrightness = WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE;
        getWindow().setAttributes(lp);
    }

    private void loadPrefs() {
        SharedPreferences prefs = getSharedPreferences(MentorService.PREFS_NAME, MODE_PRIVATE);
        String src = prefs.getString(MentorService.EXTRA_SOURCE, WebRtcStreamer.SOURCE_AUTO);
        if (WebRtcStreamer.SOURCE_USB.equals(src)) {
            rbUsb.setChecked(true);
        } else if (WebRtcStreamer.SOURCE_PHONE.equals(src)) {
            rbPhone.setChecked(true);
        } else {
            rbAuto.setChecked(true);
        }
        cbMic.setChecked(prefs.getBoolean(MentorService.EXTRA_MIC, true));
        cbTts.setChecked(prefs.getBoolean(MentorService.EXTRA_TTS, true));
    }

    private void savePrefs() {
        SharedPreferences prefs = getSharedPreferences(MentorService.PREFS_NAME, MODE_PRIVATE);
        prefs.edit()
                .putString(MentorService.EXTRA_SOURCE, getSelectedSource())
                .putBoolean(MentorService.EXTRA_MIC, cbMic.isChecked())
                .putBoolean(MentorService.EXTRA_TTS, cbTts.isChecked())
                .apply();
    }

    private String getSelectedSource() {
        int id = rgSource.getCheckedRadioButtonId();
        if (id == R.id.rbUsb) return WebRtcStreamer.SOURCE_USB;
        if (id == R.id.rbPhone) return WebRtcStreamer.SOURCE_PHONE;
        return WebRtcStreamer.SOURCE_AUTO;
    }

    private boolean ensurePermissions() {
        List<String> missing = new ArrayList<>();
        addIfMissing(missing, Manifest.permission.CAMERA);
        addIfMissing(missing, Manifest.permission.RECORD_AUDIO);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            addIfMissing(missing, Manifest.permission.POST_NOTIFICATIONS);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            addIfMissing(missing, Manifest.permission.BLUETOOTH_CONNECT);
        }
        if (missing.isEmpty()) return true;

        ActivityCompat.requestPermissions(this, missing.toArray(new String[0]), PERMISSION_REQUEST);
        return false;
    }

    private void addIfMissing(List<String> list, String perm) {
        if (ContextCompat.checkSelfPermission(this, perm) != PackageManager.PERMISSION_GRANTED) {
            list.add(perm);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, @NonNull String[] permissions, @NonNull int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == PERMISSION_REQUEST && pendingStartAfterPerms) {
            pendingStartAfterPerms = false;
            startMentorService();
        }
    }

    private void startMentorService() {
        Intent serviceIntent = new Intent(this, MentorService.class);
        serviceIntent.setAction(MentorService.ACTION_START);
        serviceIntent.putExtra(MentorService.EXTRA_SOURCE, getSelectedSource());
        serviceIntent.putExtra(MentorService.EXTRA_MIC, cbMic.isChecked());
        serviceIntent.putExtra(MentorService.EXTRA_TTS, cbTts.isChecked());

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            startForegroundService(serviceIntent);
        } else {
            startService(serviceIntent);
        }
        Toast.makeText(this, "Стрим работает и с погашенным экраном", Toast.LENGTH_SHORT).show();
        updateUI();
    }

    private void stopMentorService() {
        Intent serviceIntent = new Intent(this, MentorService.class);
        serviceIntent.setAction(MentorService.ACTION_STOP);
        startService(serviceIntent);
        Toast.makeText(this, "Стрим остановлен", Toast.LENGTH_SHORT).show();
        updateUI();
    }

    @SuppressLint("SetTextI18n")
    private void updateUI() {
        boolean running = MentorService.sIsRunning;
        if (running) {
            tvStatus.setText("Статус: СТРИМ АКТИВЕН (фон + экран выкл)");
            tvStatus.setTextColor(0xFF4CAF50);
            btnStart.setEnabled(false);
            btnStop.setEnabled(true);
            btnBlackScreen.setEnabled(true);
            setControlsEnabled(false);
        } else {
            tvStatus.setText("Статус: ОСТАНОВЛЕНО");
            tvStatus.setTextColor(0xFFF44336);
            btnStart.setEnabled(true);
            btnStop.setEnabled(false);
            btnBlackScreen.setEnabled(false);
            setControlsEnabled(true);
        }

        boolean batteryOk = isIgnoringBatteryOptimizations();
        if (batteryOk) {
            tvBatteryStatus.setText("Работа при погашенном экране: РАЗРЕШЕНА ✓");
            tvBatteryStatus.setTextColor(0xFF4CAF50);
            btnBatteryOpt.setVisibility(View.GONE);
        } else {
            tvBatteryStatus.setText("Внимание: снимите ограничение батареи!");
            tvBatteryStatus.setTextColor(0xFFF59E0B);
            btnBatteryOpt.setVisibility(View.VISIBLE);
        }

        tvCameraStatus.setText("Камера: " + MentorService.sLastCameraStatus);
        tvWebRtcStatus.setText("Сеть: " + MentorService.sLastWebRtcStatus);
        tvAudioStatus.setText(MentorService.sLastAudioStatus);
    }

    private void setControlsEnabled(boolean enabled) {
        rbAuto.setEnabled(enabled);
        rbUsb.setEnabled(enabled);
        rbPhone.setEnabled(enabled);
        cbMic.setEnabled(enabled);
        cbTts.setEnabled(enabled);
    }
}

package com.system.core;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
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

import java.util.ArrayList;
import java.util.List;

public class MainActivity extends AppCompatActivity {

    private static final int PERMISSION_REQUEST = 1001;

    private TextView tvStatus;
    private TextView tvCameraStatus;
    private TextView tvWebRtcStatus;
    private TextView tvAudioStatus;
    private RadioGroup rgSource;
    private RadioButton rbAuto;
    private RadioButton rbUsb;
    private RadioButton rbPhone;
    private CheckBox cbMic;
    private CheckBox cbTts;
    private Button btnStart;
    private Button btnStop;

    private boolean pendingStartAfterPerms = false;

    private final BroadcastReceiver statusReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            updateUI();
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        tvStatus = findViewById(R.id.tvStatus);
        tvCameraStatus = findViewById(R.id.tvCameraStatus);
        tvWebRtcStatus = findViewById(R.id.tvWebRtcStatus);
        tvAudioStatus = findViewById(R.id.tvAudioStatus);
        rgSource = findViewById(R.id.rgSource);
        rbAuto = findViewById(R.id.rbAuto);
        rbUsb = findViewById(R.id.rbUsb);
        rbPhone = findViewById(R.id.rbPhone);
        cbMic = findViewById(R.id.cbMic);
        cbTts = findViewById(R.id.cbTts);
        btnStart = findViewById(R.id.btnStart);
        btnStop = findViewById(R.id.btnStop);

        loadPrefs();

        btnStart.setOnClickListener(v -> {
            savePrefs();
            if (ensurePermissions()) {
                startMentorService();
            } else {
                pendingStartAfterPerms = true;
            }
        });

        btnStop.setOnClickListener(v -> stopMentorService());

        updateUI();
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
    protected void onStop() {
        super.onStop();
        try {
            unregisterReceiver(statusReceiver);
        } catch (Throwable ignore) {}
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
        Toast.makeText(this, "Стрим запущен — откройте mentor.html", Toast.LENGTH_SHORT).show();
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
            tvStatus.setText("Статус: СТРИМ АКТИВЕН");
            tvStatus.setTextColor(0xFF4CAF50);
            btnStart.setEnabled(false);
            btnStop.setEnabled(true);
            setControlsEnabled(false);
        } else {
            tvStatus.setText("Статус: ОСТАНОВЛЕНО");
            tvStatus.setTextColor(0xFFF44336);
            btnStart.setEnabled(true);
            btnStop.setEnabled(false);
            setControlsEnabled(true);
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

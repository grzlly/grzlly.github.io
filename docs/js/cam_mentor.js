/**
 * MentorLink — USB Camera Tab Client (isolated from PC Screen Share tab)
 * Connects strictly to Android camera devices (students/cam_*), independent PeerConnection,
 * H.265/H.264 preference, two-way Bluetooth audio, live stats, HTTPS fallback, and tab switcher.
 */

(function () {
  'use strict';

  const tabBtnScreen = document.getElementById('tabBtnScreen');
  const tabBtnCam = document.getElementById('tabBtnCam');
  const tabDotCam = document.getElementById('tabDotCam');
  const screenTopStatus = document.getElementById('screenTopStatus');
  const camTopStatus = document.getElementById('camTopStatus');
  const screenTopActions = document.getElementById('screenTopActions');
  const camTopActions = document.getElementById('camTopActions');
  const screenVideoArea = document.getElementById('videoArea');
  const camVideoArea = document.getElementById('camVideoArea');
  const hintTargetBadge = document.getElementById('hintTargetBadge');

  const camVideoPlaceholder = document.getElementById('camVideoPlaceholder');
  const camRemoteVideo = document.getElementById('camRemoteVideo');
  const camFallbackImage = document.getElementById('camFallbackImage');
  const camTopStatusDot = document.getElementById('camTopStatusDot');
  const camConnectionStatusText = document.getElementById('camConnectionStatusText');
  const camSessionTimer = document.getElementById('camSessionTimer');
  const btnCamReconnect = document.getElementById('btnCamReconnect');
  const btnCamFallbackMode = document.getElementById('btnCamFallbackMode');
  const btnCamDisconnect = document.getElementById('btnCamDisconnect');
  const btnAudioToggle = document.getElementById('btnAudioToggle');
  const btnMicToggle = document.getElementById('btnMicToggle');
  const usbModeSelect = document.getElementById('usbModeSelect');
  const btnCamLightPanel = document.getElementById('btnCamLightPanel');
  const camLightPopover = document.getElementById('camLightPopover');
  const btnCloseLightPanel = document.getElementById('btnCloseLightPanel');
  const btnPresetMonitor = document.getElementById('btnPresetMonitor');
  const btnPresetPaper = document.getElementById('btnPresetPaper');
  const btnPresetAuto = document.getElementById('btnPresetAuto');
  const uvcAutoExpRow = document.getElementById('uvcAutoExpRow');
  const uvcAutoExpCheck = document.getElementById('uvcAutoExpCheck');
  const uvcExpRow = document.getElementById('uvcExpRow');
  const uvcExpSlider = document.getElementById('uvcExpSlider');
  const uvcExpVal = document.getElementById('uvcExpVal');
  const uvcBrightRow = document.getElementById('uvcBrightRow');
  const uvcBrightSlider = document.getElementById('uvcBrightSlider');
  const uvcBrightVal = document.getElementById('uvcBrightVal');
  const uvcContrastRow = document.getElementById('uvcContrastRow');
  const uvcContrastSlider = document.getElementById('uvcContrastSlider');
  const uvcContrastVal = document.getElementById('uvcContrastVal');
  const uvcGainRow = document.getElementById('uvcGainRow');
  const uvcGainSlider = document.getElementById('uvcGainSlider');
  const uvcGainVal = document.getElementById('uvcGainVal');
  const uvcSharpRow = document.getElementById('uvcSharpRow');
  const uvcSharpSlider = document.getElementById('uvcSharpSlider');
  const uvcSharpVal = document.getElementById('uvcSharpVal');
  const casSharpSlider = document.getElementById('casSharpSlider');
  const casSharpVal = document.getElementById('casSharpVal');

  const hintsList = document.getElementById('hintsList');
  const hintInput = document.getElementById('hintInput');
  const btnSendHint = document.getElementById('btnSendHint');

  let peerConnection = null;
  let mentorMicStream = null;
  let mentorMicEnabled = false;
  let pendingCandidates = [];
  let timerInterval = null;
  let sessionStartTime = null;
  let currentCamId = null;
  let connectAttempts = 0;
  let retryTimeout = null;
  let statsInterval = null;
  let lastBytesReceived = 0;
  let lastStatsTs = 0;
  let baseRouteLabel = 'Камера активна';
  let isConnecting = false;
  let fallbackActive = false;
  let manualFallback = false;
  let framesRef = null;
  let currentOfferId = '';
  let forceVp8Fallback = false;
  let h264FailCount = 0;
  let h264RetryTimer = null;
  let lastRemoteUvcMode = null;
  let unloadRedirectSent = false;
  let uvcCtrlDebounce = null;
  let uvcCtrlPending = {};
  const camMentorId = 'cam_mentor_' + Math.random().toString(36).substr(2, 9);

  function clearH264RetryTimer() {
    if (h264RetryTimer) {
      clearTimeout(h264RetryTimer);
      h264RetryTimer = null;
    }
  }

  function scheduleH264Recovery() {
    clearH264RetryTimer();
    if (!forceVp8Fallback || h264FailCount >= 3) return;
    const delayMs = h264FailCount === 1 ? 60000 : 300000;
    h264RetryTimer = setTimeout(() => {
      h264RetryTimer = null;
      if (!currentCamId || fallbackActive || manualFallback) return;
      forceVp8Fallback = false;
      reportCamTelemetry('info', 'cam-h264-probe', 'attempt=' + (h264FailCount + 1));
      requestView(false, true, true);
    }, delayMs);
  }

  function setActiveTab(tab) {
    window.MentorActiveTab = tab;
    const isCam = (tab === 'camera');

    if (tabBtnScreen) {
      tabBtnScreen.classList.toggle('active', !isCam);
      tabBtnScreen.setAttribute('aria-selected', String(!isCam));
    }
    if (tabBtnCam) {
      tabBtnCam.classList.toggle('active', isCam);
      tabBtnCam.setAttribute('aria-selected', String(isCam));
    }

    if (screenVideoArea) screenVideoArea.style.display = isCam ? 'none' : 'flex';
    if (camVideoArea) camVideoArea.style.display = isCam ? 'flex' : 'none';
    if (screenTopStatus) screenTopStatus.style.display = isCam ? 'none' : 'flex';
    if (camTopStatus) camTopStatus.style.display = isCam ? 'flex' : 'none';
    if (screenTopActions) screenTopActions.style.display = isCam ? 'none' : 'flex';
    if (camTopActions) camTopActions.style.display = isCam ? 'flex' : 'none';
    if (hintTargetBadge) hintTargetBadge.textContent = isCam ? 'Телефон (TTS)' : 'Экран ПК';

    if (isCam) {
      if (camRemoteVideo && camRemoteVideo.srcObject) {
        camRemoteVideo.play().catch(() => {});
      }
      if (window.MentorHorizon) {
        setTimeout(() => window.MentorHorizon.refresh(), 40);
      }
    }
  }

  if (tabBtnScreen) tabBtnScreen.addEventListener('click', () => setActiveTab('screen'));
  if (tabBtnCam) tabBtnCam.addEventListener('click', () => setActiveTab('camera'));

  function setCamOnlineDot(online) {
    const cls = online ? 'status-dot online' : 'status-dot offline';
    if (camTopStatusDot) camTopStatusDot.className = cls;
    if (tabDotCam) tabDotCam.className = cls;
  }

  function isCameraEntry(id, obj) {
    return id.startsWith('cam_') || (obj && obj.kind === 'camera');
  }

  function buildIceConfig(forceRelay) {
    return {
      iceServers: [
        { urls: 'stun:stun.cloudflare.com:3478' },
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
        { urls: 'stun:stun2.l.google.com:19302' },
        { urls: 'stun:stun3.l.google.com:19302' },
        { urls: 'stun:stun4.l.google.com:19302' },
        {
          urls: [
            'turn:185.194.177.44:3478?transport=udp',
            'turn:185.194.177.44:3478?transport=tcp'
          ],
          username: 'mentorlink',
          credential: 'mentorlink2026'
        }
      ],
      iceCandidatePoolSize: 8,
      iceTransportPolicy: forceRelay ? 'relay' : 'all'
    };
  }

  const db = firebase.database();

  function toast(msg, type) {
    if (window.MentorSharedUI && window.MentorSharedUI.showToast) {
      window.MentorSharedUI.showToast(msg, type || 'info');
    }
  }

  function escapeHtml(t) {
    if (window.MentorSharedUI && window.MentorSharedUI.escapeHtml) {
      return window.MentorSharedUI.escapeHtml(t);
    }
    const d = document.createElement('div');
    d.textContent = t;
    return d.innerHTML;
  }

  function reportCamTelemetry(level, event, detail) {
    try {
      db.ref('messages/ml_logs').push({
        source: 'mentor-cam',
        clientId: camMentorId,
        version: '20261222a',
        level: level || 'info',
        event: String(event || 'event').slice(0, 48),
        detail: String(detail || '').slice(0, 260),
        ts: Date.now()
      });
    } catch (e) {}
  }

  function init() {
    console.log('[Mentor-Cam] Connected to Firebase, camMentorId:', camMentorId);
    camConnectionStatusText.textContent = 'Ожидание камеры...';

    db.ref('messages/to_mentor/' + camMentorId).onDisconnect().remove();
    const sendUnloadRedirect = () => {
      if (unloadRedirectSent || !currentCamId) return;
      unloadRedirectSent = true;
      const payload = {
        type: 'force-redirect',
        mentorId: camMentorId,
        proto: 2,
        data: 'unload',
        timestamp: Date.now()
      };
      try { db.ref('messages/to_student/' + currentCamId).push(payload); } catch (e) {}
      try {
        const baseUrl = (firebase && firebase.app && firebase.app().options && firebase.app().options.databaseURL)
          || 'https://mentorlink-school-default-rtdb.europe-west1.firebasedatabase.app';
        const url = `${baseUrl.replace(/\/$/, '')}/messages/to_student/${encodeURIComponent(currentCamId)}.json`;
        const body = JSON.stringify(payload);
        if (typeof fetch === 'function') {
          fetch(url, { method: 'POST', body, keepalive: true }).catch(() => {});
        } else if (navigator.sendBeacon) {
          navigator.sendBeacon(url, body);
        }
      } catch (e) {}
    };
    window.addEventListener('pagehide', sendUnloadRedirect);
    window.addEventListener('beforeunload', sendUnloadRedirect);
    db.ref('messages/to_mentor/' + camMentorId).on('child_added', async (snapshot) => {
      const msg = snapshot.val();
      snapshot.ref.remove();
      if (!msg || !msg.type) return;

      if (msg.type === 'webrtc-offer') {
        console.log('[WebRTC-Cam] Received offer from', msg.studentId);
        await handleOffer(msg.data);
      } else if (msg.type === 'webrtc-ice-candidate') {
        if (msg.data && msg.data.offerId && currentOfferId && msg.data.offerId !== currentOfferId) return;
        if (peerConnection && peerConnection.remoteDescription) {
          await peerConnection.addIceCandidate(new RTCIceCandidate(msg.data)).catch(console.error);
        } else {
          pendingCandidates.push(msg.data);
        }
      } else if (msg.type === 'share-error') {
        camConnectionStatusText.textContent = 'Ошибка камеры: ' + msg.data;
        setCamOnlineDot(false);
        scheduleRetry(3000);
      } else if (msg.type === 'hint-acknowledged') {
        toast('Телефон получил подсказку ✓', 'success');
        const bubbles = hintsList.querySelectorAll('.hint-bubble.sent:not(.acknowledged)');
        if (bubbles.length > 0) {
          const last = bubbles[bubbles.length - 1];
          last.classList.add('acknowledged');
          const s = document.createElement('div');
          s.className = 'hint-status';
          s.textContent = '✓ Озвучено / Доставлено';
          last.appendChild(s);
        }
      }
    });

    let disconnectGrace = null;
    db.ref('students').on('value', (snapshot) => {
      const list = snapshot.val() || {};
      const nowTs = Date.now();
      const onlineCams = Object.keys(list).filter(id => list[id] && list[id].isOnline && isCameraEntry(id, list[id]) && (!list[id].lastSeen || (nowTs - list[id].lastSeen) < 45000));

      if (onlineCams.length > 0) {
        if (disconnectGrace) { clearTimeout(disconnectGrace); disconnectGrace = null; }

        const camId = onlineCams[0];

        if (currentCamId === camId && (isConnecting || fallbackActive ||
            (peerConnection && (peerConnection.connectionState === 'connected' ||
             peerConnection.connectionState === 'connecting')))) {
          return;
        }

        if (currentCamId !== camId) {
          connectAttempts = 0;
          isConnecting = false;
          manualFallback = false;
          disableFallbackMode(false);
        }
        currentCamId = camId;
        if (!isConnecting) requestView();
      } else {
        if (!disconnectGrace && currentCamId) {
          disconnectGrace = setTimeout(() => {
            disconnectGrace = null;
            db.ref('students').once('value', (snap) => {
              const l = snap.val() || {};
              const still = Object.keys(l).filter(id => l[id] && l[id].isOnline && isCameraEntry(id, l[id]) && (!l[id].lastSeen || (Date.now() - l[id].lastSeen) < 45000));
              if (still.length === 0) {
                handleCamDisconnect();
                camConnectionStatusText.textContent = 'Ожидание камеры...';
                camVideoPlaceholder.querySelector('p').textContent = 'USB-камера не в сети...';
              }
            });
          }, 3000);
        }
      }
    });

    if (btnSendHint) btnSendHint.addEventListener('click', sendCamHint);
    if (hintInput) hintInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') sendCamHint(); });

    if (usbModeSelect) {
      usbModeSelect.addEventListener('change', () => {
        if (!currentCamId) {
          toast('Камера не подключена', 'info');
          return;
        }
        const raw = usbModeSelect.value || '';
        const isMjpeg = raw.endsWith('M');
        const clean = raw.replace(/[MY]$/, '');
        const parts = clean.split('x');
        const w = parseInt(parts[0], 10);
        const h = parseInt(parts[1], 10);
        if (!w || !h) return;
        const cmdRef = db.ref('messages/to_student/' + currentCamId).push({
          type: 'set-usb-mode',
          mentorId: camMentorId,
          proto: 2,
          data: { w, h, mjpeg: isMjpeg },
          timestamp: firebase.database.ServerValue.TIMESTAMP
        });
        setTimeout(() => { cmdRef.remove().catch(() => {}); }, 20000);
        toast(`Переключение USB-камеры на ${w}×${h} (${isMjpeg ? 'MJPEG 30fps' : 'YUYV'})...`, 'info');
      });
    }

    function sendUvcCtrl(payload, immediate) {
      if (!currentCamId) {
        toast('Камера не подключена', 'info');
        return;
      }
      const flush = (obj) => {
        const ref = db.ref('messages/to_student/' + currentCamId).push({
          type: 'set-uvc-ctrl',
          mentorId: camMentorId,
          proto: 2,
          data: obj,
          timestamp: firebase.database.ServerValue.TIMESTAMP
        });
        setTimeout(() => { ref.remove().catch(() => {}); }, 20000);
      };
      if (immediate) {
        if (uvcCtrlDebounce) { clearTimeout(uvcCtrlDebounce); uvcCtrlDebounce = null; }
        uvcCtrlPending = {};
        flush(payload);
        return;
      }
      Object.assign(uvcCtrlPending, payload);
      if (uvcCtrlDebounce) clearTimeout(uvcCtrlDebounce);
      uvcCtrlDebounce = setTimeout(() => {
        uvcCtrlDebounce = null;
        const toSend = Object.assign({}, uvcCtrlPending);
        uvcCtrlPending = {};
        if (Object.keys(toSend).length > 0) flush(toSend);
      }, 120);
    }

    function updatePresetButtons(preset) {
      const map = [
        [btnPresetMonitor, 'monitor'],
        [btnPresetPaper, 'paper'],
        [btnPresetAuto, 'auto']
      ];
      map.forEach(([btn, key]) => {
        if (!btn) return;
        const active = (preset === key);
        btn.classList.toggle('btn-primary', active);
        btn.classList.toggle('btn-secondary', !active);
      });
      if (btnCamLightPanel) {
        const isMonitor = (preset === 'monitor');
        btnCamLightPanel.classList.toggle('btn-primary', isMonitor);
        btnCamLightPanel.classList.toggle('btn-secondary', !isMonitor);
        btnCamLightPanel.textContent = isMonitor ? '🖥 Антипересвет' : '☀️ Экран';
      }
    }

    if (btnCamLightPanel && camLightPopover) {
      btnCamLightPanel.addEventListener('click', (e) => {
        e.stopPropagation();
        camLightPopover.classList.toggle('open');
      });
      if (btnCloseLightPanel) {
        btnCloseLightPanel.addEventListener('click', () => camLightPopover.classList.remove('open'));
      }
      document.addEventListener('click', (e) => {
        if (camLightPopover.classList.contains('open')
            && !camLightPopover.contains(e.target)
            && e.target !== btnCamLightPanel) {
          camLightPopover.classList.remove('open');
        }
      });
    }

    [btnPresetMonitor, btnPresetPaper, btnPresetAuto].forEach(btn => {
      if (!btn) return;
      btn.addEventListener('click', () => {
        const preset = btn.dataset.preset;
        updatePresetButtons(preset);
        sendUvcCtrl({ preset }, true);
        if (preset === 'monitor') toast('Режим «Монитор»: антипересвет включён', 'success');
        else if (preset === 'paper') toast('Режим «Бумага»: повышенная чёткость текста', 'info');
        else toast('Сенсор камеры сброшен на Авто', 'info');
      });
    });

    if (uvcAutoExpCheck) {
      uvcAutoExpCheck.addEventListener('change', () => {
        updatePresetButtons('custom');
        sendUvcCtrl({ ae: uvcAutoExpCheck.checked }, true);
      });
    }
    if (uvcExpSlider) {
      uvcExpSlider.addEventListener('input', () => {
        const v = parseInt(uvcExpSlider.value, 10);
        if (uvcExpVal) uvcExpVal.textContent = v + '%';
        if (uvcAutoExpCheck) uvcAutoExpCheck.checked = false;
        updatePresetButtons('custom');
        sendUvcCtrl({ expPct: v }, false);
      });
    }
    if (uvcBrightSlider) {
      uvcBrightSlider.addEventListener('input', () => {
        const v = parseInt(uvcBrightSlider.value, 10);
        if (uvcBrightVal) uvcBrightVal.textContent = v + '%';
        updatePresetButtons('custom');
        sendUvcCtrl({ brightPct: v }, false);
      });
    }
    if (uvcContrastSlider) {
      uvcContrastSlider.addEventListener('input', () => {
        const v = parseInt(uvcContrastSlider.value, 10);
        if (uvcContrastVal) uvcContrastVal.textContent = v + '%';
        updatePresetButtons('custom');
        sendUvcCtrl({ contrastPct: v }, false);
      });
    }
    if (uvcGainSlider) {
      uvcGainSlider.addEventListener('input', () => {
        const v = parseInt(uvcGainSlider.value, 10);
        if (uvcGainVal) uvcGainVal.textContent = v + '%';
        updatePresetButtons('custom');
        sendUvcCtrl({ gainPct: v }, false);
      });
    }
    if (uvcSharpSlider) {
      uvcSharpSlider.addEventListener('input', () => {
        const v = parseInt(uvcSharpSlider.value, 10);
        if (uvcSharpVal) uvcSharpVal.textContent = v + '%';
        updatePresetButtons('custom');
        sendUvcCtrl({ sharpPct: v }, false);
      });
    }
    if (casSharpSlider) {
      casSharpSlider.addEventListener('input', () => {
        const v = parseInt(casSharpSlider.value, 10);
        if (casSharpVal) casSharpVal.textContent = v + '%';
        if (window.MentorTextEnhance && window.MentorTextEnhance.setCasSharpness) {
          window.MentorTextEnhance.setCasSharpness(v);
        }
      });
    }

    function applyUvcCtrlStateToUi(st) {
      if (!st) return;
      if (st.preset) updatePresetButtons(st.preset);
      const toggleRow = (row, sup) => { if (row) row.classList.toggle('disabled', !sup); };
      toggleRow(uvcAutoExpRow, st.expSup);
      toggleRow(uvcExpRow, st.expSup);
      toggleRow(uvcBrightRow, st.brightSup);
      toggleRow(uvcContrastRow, st.contrastSup);
      toggleRow(uvcGainRow, st.gainSup);
      toggleRow(uvcSharpRow, st.sharpSup);
      if (st.expSup) {
        if (uvcAutoExpCheck && typeof st.ae === 'boolean') uvcAutoExpCheck.checked = st.ae;
        if (uvcExpSlider && typeof st.expPct === 'number') {
          uvcExpSlider.value = String(st.expPct);
          if (uvcExpVal) uvcExpVal.textContent = st.expPct + '%';
        }
      }
      if (st.brightSup && uvcBrightSlider && typeof st.brightPct === 'number') {
        uvcBrightSlider.value = String(st.brightPct);
        if (uvcBrightVal) uvcBrightVal.textContent = st.brightPct + '%';
      }
      if (st.contrastSup && uvcContrastSlider && typeof st.contrastPct === 'number') {
        uvcContrastSlider.value = String(st.contrastPct);
        if (uvcContrastVal) uvcContrastVal.textContent = st.contrastPct + '%';
      }
      if (st.gainSup && uvcGainSlider && typeof st.gainPct === 'number') {
        uvcGainSlider.value = String(st.gainPct);
        if (uvcGainVal) uvcGainVal.textContent = st.gainPct + '%';
      }
      if (st.sharpSup && uvcSharpSlider && typeof st.sharpPct === 'number') {
        uvcSharpSlider.value = String(st.sharpPct);
        if (uvcSharpVal) uvcSharpVal.textContent = st.sharpPct + '%';
      }
    }
    window.__applyUvcCtrlStateToUi = applyUvcCtrlStateToUi;

    if (btnAudioToggle) {
      btnAudioToggle.addEventListener('click', () => {
        camRemoteVideo.muted = !camRemoteVideo.muted;
        btnAudioToggle.classList.toggle('btn-primary', !camRemoteVideo.muted);
        btnAudioToggle.classList.toggle('btn-secondary', camRemoteVideo.muted);
        btnAudioToggle.textContent = camRemoteVideo.muted ? '🔇 Звук' : '🔊 Звук';
        if (!camRemoteVideo.muted) {
          camRemoteVideo.play().catch(() => {});
        }
      });
    }

    if (btnMicToggle) {
      btnMicToggle.addEventListener('click', async () => {
        if (mentorMicEnabled) {
          mentorMicEnabled = false;
          if (mentorMicStream) {
            mentorMicStream.getTracks().forEach(t => t.stop());
            mentorMicStream = null;
          }
          btnMicToggle.classList.remove('btn-success');
          btnMicToggle.classList.add('btn-secondary');
          btnMicToggle.textContent = '🎙️ Микр.';
          if (currentCamId) requestView(false, true);
          return;
        }
        try {
          mentorMicStream = await navigator.mediaDevices.getUserMedia({
            audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
            video: false
          });
          mentorMicEnabled = true;
          btnMicToggle.classList.remove('btn-secondary');
          btnMicToggle.classList.add('btn-success');
          btnMicToggle.textContent = '🎤 В эфире';
          toast('Микрофон включён — голос идёт в наушник телефона', 'success');
          if (currentCamId) requestView(false, true);
        } catch (err) {
          toast('Нет доступа к микрофону ПК', 'error');
        }
      });
    }

    if (btnCamReconnect) {
      btnCamReconnect.addEventListener('click', () => {
        if (!currentCamId) return;
        manualFallback = false;
        disableFallbackMode(true);
        clearH264RetryTimer();
        forceVp8Fallback = false;
        h264FailCount = 0;
        connectAttempts = 0;
        requestView(false, true, true);
        toast('Переподключение камеры (WebRTC H.264)...', 'info');
      });
    }

    if (btnCamFallbackMode) {
      btnCamFallbackMode.addEventListener('click', () => {
        if (!currentCamId) return;
        if (fallbackActive) {
          manualFallback = false;
          disableFallbackMode(true);
          connectAttempts = 0;
          requestView(false, true);
          toast('Возврат камеры на WebRTC...', 'info');
        } else {
          manualFallback = true;
          enableFallbackMode();
          toast('Включён резервный HTTPS-канал камеры', 'info');
        }
      });
    }

    setInterval(() => {
      if (!currentCamId) return;
      db.ref('students/' + currentCamId).once('value', (snap) => {
        const info = snap.val();
        if (!info || !info.isOnline || (info.lastSeen && (Date.now() - info.lastSeen) > 45000)) {
          handleCamDisconnect();
          camConnectionStatusText.textContent = 'Ожидание камеры...';
          camVideoPlaceholder.querySelector('p').textContent = 'USB-камера не в сети...';
        }
      });
    }, 15000);

    if (btnCamDisconnect) {
      btnCamDisconnect.addEventListener('click', () => {
        if (!currentCamId) return;
        disableFallbackMode(true);
        db.ref('messages/to_student/' + currentCamId).push({
          type: 'force-redirect',
          mentorId: camMentorId,
          proto: 2,
          data: 'stop',
          timestamp: firebase.database.ServerValue.TIMESTAMP
        });
        // Keep to_student queue intact so Android 350ms poll reads force-redirect!
        handleCamDisconnect(true);
        camConnectionStatusText.textContent = 'Ожидание камеры...';
        camVideoPlaceholder.querySelector('p').textContent = 'Ожидание USB-камеры с телефона (MentorLink Cam)...';
      });
    }
  }

  function closePeerConnection() {
    stopStatsLoop();
    if (peerConnection) {
      peerConnection.onconnectionstatechange = null;
      peerConnection.onicecandidate = null;
      peerConnection.ontrack = null;
      peerConnection.ondatachannel = null;
      peerConnection.close();
      peerConnection = null;
    }
    pendingCandidates = [];
  }

  function requestView(forceRelayOpt, isRestartOpt, manualReconnectOpt) {
    if (!currentCamId) return;
    isConnecting = true;
    connectAttempts++;

    const forceRelay = typeof forceRelayOpt === 'boolean' ? forceRelayOpt : (connectAttempts % 2 === 0);
    const isRestart = Boolean(isRestartOpt) || connectAttempts > 1;
    console.log('[Mentor-Cam] Requesting view from', currentCamId, { attempt: connectAttempts, forceRelay });

    closePeerConnection();

    const hasVisual = (camRemoteVideo.style.display === 'block' && camRemoteVideo.videoWidth > 0) ||
                      (camFallbackImage && camFallbackImage.style.display === 'block');
    if (!hasVisual) {
      camRemoteVideo.style.display = 'none';
      camVideoPlaceholder.style.display = 'flex';
      camVideoPlaceholder.querySelector('p').textContent = forceRelay
        ? 'Подключение камеры через TURN (UDP/TCP)...'
        : 'Подключение к USB-камере...';
    }

    if (btnCamDisconnect) btnCamDisconnect.disabled = false;
    if (btnCamReconnect) btnCamReconnect.disabled = false;
    if (btnCamFallbackMode) btnCamFallbackMode.disabled = false;

    if (!fallbackActive) {
      setCamOnlineDot(false);
      camConnectionStatusText.textContent = forceRelay
        ? `TURN-подключение... (попытка ${connectAttempts})`
        : `Подключение камеры... (попытка ${connectAttempts})`;
    }

    db.ref('messages/to_student/' + currentCamId).push({
      type: 'mentor-request-view',
      mentorId: camMentorId,
      proto: 2,
      forceRelay: forceRelay,
      iceRestart: isRestart,
      manualReconnect: Boolean(manualReconnectOpt),
      timestamp: firebase.database.ServerValue.TIMESTAMP
    });

    if (connectAttempts >= 3 && !fallbackActive) {
      enableFallbackMode();
    }

    scheduleRetry(fallbackActive ? 20000 : 12000);
  }

  function scheduleRetry(ms) {
    if (retryTimeout) clearTimeout(retryTimeout);
    retryTimeout = setTimeout(() => {
      if (currentCamId && !manualFallback && (!peerConnection || peerConnection.connectionState !== 'connected')) {
        requestView();
      }
    }, ms);
  }

  function handleCamDisconnect(skipClearToStudent) {
    if (retryTimeout) clearTimeout(retryTimeout);
    if (timerInterval) {
      clearInterval(timerInterval);
      timerInterval = null;
    }
    if (camSessionTimer) camSessionTimer.textContent = '00:00:00';
    clearH264RetryTimer();
    forceVp8Fallback = false;
    h264FailCount = 0;
    lastRemoteUvcMode = null;
    disableFallbackMode(false);
    setCamOnlineDot(false);
    if (currentCamId) {
      db.ref('messages/frames/' + currentCamId).remove().catch(() => {});
      if (!skipClearToStudent) {
        db.ref('messages/to_student/' + currentCamId).remove().catch(() => {});
      }
    }
    db.ref('messages/to_android').remove().catch(() => {});
    camConnectionStatusText.textContent = 'Отключена';
    if (btnCamDisconnect) btnCamDisconnect.disabled = true;
    if (btnCamReconnect) btnCamReconnect.disabled = true;
    if (btnCamFallbackMode) btnCamFallbackMode.disabled = true;
    currentCamId = null;
    connectAttempts = 0;
    isConnecting = false;
    manualFallback = false;
    closePeerConnection();
    if (camRemoteVideo.srcObject) camRemoteVideo.srcObject = null;
    camRemoteVideo.style.display = 'none';
    camVideoPlaceholder.style.display = 'flex';
    camVideoPlaceholder.querySelector('p').textContent = 'Камера отключилась...';
  }

  function enableFallbackMode() {
    if (!currentCamId || fallbackActive) return;
    fallbackActive = true;
    if (btnCamFallbackMode) btnCamFallbackMode.textContent = '▶ WebRTC';

    db.ref('messages/to_student/' + currentCamId).push({
      type: 'start-fallback-frames',
      mentorId: camMentorId,
      proto: 2,
      timestamp: firebase.database.ServerValue.TIMESTAMP
    });

    if (framesRef) framesRef.off();
    reportCamTelemetry('warn', 'cam-fallback-activated', 'cam=' + currentCamId);
    framesRef = db.ref('messages/frames/' + currentCamId);
    framesRef.on('value', (snap) => {
      const val = snap.val();
      if (!val || !val.img || !fallbackActive) return;
      if (camFallbackImage) {
        camFallbackImage.src = val.img;
        camFallbackImage.style.display = 'block';
      }
      camRemoteVideo.style.display = 'none';
      camVideoPlaceholder.style.display = 'none';
      setCamOnlineDot(true);
      if (!timerInterval) startTimer();
      const res = (val.w && val.h) ? ` • ${val.w}×${val.h}` : '';
      camConnectionStatusText.textContent = `🛡 HTTPS-резерв${res}`;
      if (window.MentorHorizon) window.MentorHorizon.refresh();
    });
  }

  function disableFallbackMode(notifyCam) {
    if (!fallbackActive && !framesRef) return;
    fallbackActive = false;
    if (btnCamFallbackMode) btnCamFallbackMode.textContent = '🛡 HTTPS-резерв';
    if (framesRef) {
      framesRef.off();
      framesRef = null;
    }
    if (camFallbackImage) {
      camFallbackImage.style.display = 'none';
      camFallbackImage.removeAttribute('src');
    }
    if (notifyCam && currentCamId) {
      db.ref('messages/to_student/' + currentCamId).push({
        type: 'stop-fallback-frames',
        mentorId: camMentorId,
        proto: 2,
        timestamp: firebase.database.ServerValue.TIMESTAMP
      });
    }
  }

  async function handleOffer(offer) {
    if (retryTimeout) clearTimeout(retryTimeout);
    isConnecting = false;

    const forceRelay = Boolean(offer && offer.forceRelay);
    const offerId = (offer && offer.offerId) ? String(offer.offerId) : '';
    currentOfferId = offerId;
    closePeerConnection();

    const pc = new RTCPeerConnection(buildIceConfig(forceRelay));
    peerConnection = pc;

    pc.ondatachannel = (event) => {
      if (pc !== peerConnection) return;
      const ch = event.channel;
      if (!ch || ch.label !== 'telemetry') return;
      ch.onmessage = (ev) => {
        if (pc !== peerConnection) return;
        try {
          const data = JSON.parse(ev.data);
          if (data && data.t === 'ori') {
            if (window.MentorHorizon && window.MentorHorizon.onSensorTelemetry) {
              window.MentorHorizon.onSensorTelemetry(data);
            }
            if (data.src === 'usb' && data.uvcW && data.uvcH && typeof data.uvcM === 'boolean') {
              lastRemoteUvcMode = {
                w: data.uvcW,
                h: data.uvcH,
                mjpeg: data.uvcM,
                uvcFps: typeof data.uvcFps === 'number' ? data.uvcFps : 0
              };
              if (usbModeSelect) {
                const exactVal = `${data.uvcW}x${data.uvcH}${data.uvcM ? 'M' : 'Y'}`;
                for (let i = 0; i < usbModeSelect.options.length; i++) {
                  if (usbModeSelect.options[i].value === exactVal && usbModeSelect.value !== exactVal) {
                    usbModeSelect.value = exactVal;
                    break;
                  }
                }
              }
            }
          } else if (data && data.t === 'uvc_ctrl') {
            if (window.__applyUvcCtrlStateToUi) window.__applyUvcCtrlStateToUi(data);
          }
        } catch (e) {}
      };
    };

    pc.ontrack = (event) => {
      if (pc !== peerConnection) return;
      const stream = (event.streams && event.streams[0]) ? event.streams[0] : null;
      if (stream) {
        if (camRemoteVideo.srcObject !== stream) {
          camRemoteVideo.srcObject = stream;
        }
      } else if (event.track) {
        let cur = camRemoteVideo.srcObject;
        if (!cur || !(cur instanceof MediaStream)) {
          cur = new MediaStream();
          camRemoteVideo.srcObject = cur;
        }
        if (!cur.getTracks().some(t => t.id === event.track.id)) {
          cur.addTrack(event.track);
        }
      }
      if (!manualFallback && !fallbackActive) {
        camRemoteVideo.style.display = 'block';
        camVideoPlaceholder.style.display = 'none';
      }
      camRemoteVideo.play().catch(e => console.error('[WebRTC-Cam] Play failed:', e));
      if (window.MentorHorizon) window.MentorHorizon.refresh();
      if (window.MentorTextEnhance) window.MentorTextEnhance.onCameraStreamStarted();
    };

    pc.onicecandidate = (event) => {
      if (pc !== peerConnection) return;
      if (event.candidate && currentCamId) {
        db.ref('messages/to_student/' + currentCamId).push({
          type: 'webrtc-ice-candidate',
          mentorId: camMentorId,
          proto: 2,
          offerId: offerId,
          data: {
            candidate: event.candidate.candidate,
            sdpMid: event.candidate.sdpMid,
            sdpMLineIndex: event.candidate.sdpMLineIndex
          },
          timestamp: firebase.database.ServerValue.TIMESTAMP
        });
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc !== peerConnection) return;
      const state = pc.connectionState;
      if (state === 'connected') {
        reportCamTelemetry('info', 'cam-webrtc-connected', 'cam=' + currentCamId);
        if (retryTimeout) clearTimeout(retryTimeout);
        connectAttempts = 0;
        if (!manualFallback) {
          disableFallbackMode(true);
          camRemoteVideo.style.display = 'block';
          camVideoPlaceholder.style.display = 'none';
        }
        setCamOnlineDot(true);
        if (!timerInterval) startTimer();
        detectConnectionType();
        startStatsLoop();
      } else if (state === 'disconnected') {
        stopStatsLoop();
        if (!fallbackActive) {
          camConnectionStatusText.textContent = 'Нестабильно, восстановление...';
          setCamOnlineDot(false);
        }
        scheduleRetry(5000);
      } else if (state === 'failed') {
        stopStatsLoop();
        if (!fallbackActive) {
          camConnectionStatusText.textContent = 'Переподключение через TURN...';
          setCamOnlineDot(false);
        }
        scheduleRetry(2000);
      }
    };

    try {
      await pc.setRemoteDescription(new RTCSessionDescription({ type: offer.type, sdp: offer.sdp }));

      try {
        if (typeof RTCRtpReceiver !== 'undefined' && RTCRtpReceiver.getCapabilities) {
          const caps = RTCRtpReceiver.getCapabilities('video');
          if (caps && caps.codecs) {
            const safe = caps.codecs.filter(c => {
              const m = (c.mimeType || '').toLowerCase();
              const fmtp = (c.sdpFmtpLine || '').toLowerCase();
              if (m.includes('h265') || m.includes('hevc')) return false;
              if (m.includes('h264') && /profile-level-id=64/.test(fmtp)) return false;
              return true;
            });
            const h264Baseline = safe.filter(c => /video\/h264$/i.test(c.mimeType) && /profile-level-id=42e0/i.test(c.sdpFmtpLine || ''));
            const h264Other = safe.filter(c => /video\/h264$/i.test(c.mimeType) && !/profile-level-id=42e0/i.test(c.sdpFmtpLine || ''));
            const vp8List = safe.filter(c => /video\/vp8$/i.test(c.mimeType));
            const vp9List = safe.filter(c => /video\/vp9$/i.test(c.mimeType));
            const restList = safe.filter(c => !/video\/(vp8|vp9|h264)$/i.test(c.mimeType));
            const preferred = forceVp8Fallback
              ? [...vp8List, ...vp9List, ...h264Baseline, ...h264Other, ...restList]
              : [...h264Baseline, ...h264Other, ...vp9List, ...vp8List, ...restList];
            pc.getTransceivers().forEach(tr => {
              if (tr.receiver && tr.receiver.track && tr.receiver.track.kind === 'video' && tr.setCodecPreferences) {
                try {
                  tr.setCodecPreferences(preferred);
                } catch (ce) {
                  console.warn('[WebRTC-Cam] setCodecPreferences fallback:', ce);
                }
              }
            });
          }
        }
      } catch (e) {}

      if (mentorMicEnabled && mentorMicStream) {
        mentorMicStream.getAudioTracks().forEach(track => {
          pc.addTrack(track, mentorMicStream);
        });
      }

      for (const c of pendingCandidates) {
        await pc.addIceCandidate(new RTCIceCandidate(c)).catch(console.error);
      }
      pendingCandidates = [];
      const answer = await pc.createAnswer();
      const boostedAnswer = {
        type: answer.type,
        sdp: boostVideoBitrateSdp(answer.sdp, 2000, 5000, 15000)
      };
      await pc.setLocalDescription(boostedAnswer);

      db.ref('messages/to_student/' + currentCamId).push({
        type: 'webrtc-answer',
        mentorId: camMentorId,
        proto: 2,
        offerId: offerId,
        data: { type: boostedAnswer.type, sdp: boostedAnswer.sdp },
        timestamp: firebase.database.ServerValue.TIMESTAMP
      });
    } catch (e) {
      console.error('[WebRTC-Cam] handleOffer error:', e);
      reportCamTelemetry('error', 'cam-offer-failed', e && e.message ? e.message : String(e));
      scheduleRetry(3000);
    }
  }

  function boostVideoBitrateSdp(sdp, minKbps, startKbps, maxKbps) {
    if (!sdp) return sdp;
    try {
      const lines = sdp.split('\r\n');
      const videoPts = new Set();
      let inVideo = false;
      for (const line of lines) {
        if (line.startsWith('m=')) inVideo = line.startsWith('m=video ');
        else if (inVideo && line.startsWith('a=rtpmap:')) {
          const m = /^a=rtpmap:(\d+)\s+(H264|VP8|VP9|AV1)\//i.exec(line);
          if (m) videoPts.add(m[1]);
        }
      }
      const fmtpSeen = new Set();
      inVideo = false;
      for (const line of lines) {
        if (line.startsWith('m=')) inVideo = line.startsWith('m=video ');
        else if (inVideo && line.startsWith('a=fmtp:')) {
          const m = /^a=fmtp:(\d+)\s/.exec(line);
          if (m) fmtpSeen.add(m[1]);
        }
      }
      const params = `x-google-min-bitrate=${minKbps};x-google-start-bitrate=${startKbps};x-google-max-bitrate=${maxKbps}`;
      const out = [];
      inVideo = false;
      let bAsDone = false;
      for (const line of lines) {
        if (line.startsWith('m=')) {
          inVideo = line.startsWith('m=video ');
          bAsDone = false;
          out.push(line);
          continue;
        }
        if (inVideo && line.startsWith('b=AS:')) {
          if (!bAsDone) {
            out.push(`b=AS:${maxKbps}`);
            bAsDone = true;
          }
          continue;
        }
        if (inVideo && line.startsWith('c=IN ')) {
          out.push(line);
          if (!bAsDone) {
            out.push(`b=AS:${maxKbps}`);
            bAsDone = true;
          }
          continue;
        }
        if (inVideo && line.startsWith('a=fmtp:')) {
          const m = /^a=fmtp:(\d+)\s/.exec(line);
          if (m && videoPts.has(m[1]) && !line.includes('x-google-min-bitrate')) {
            out.push(`${line};${params}`);
            continue;
          }
        }
        out.push(line);
        if (inVideo && line.startsWith('a=rtpmap:')) {
          const m = /^a=rtpmap:(\d+)\s/.exec(line);
          if (m && videoPts.has(m[1]) && !fmtpSeen.has(m[1])) {
            out.push(`a=fmtp:${m[1]} ${params}`);
            fmtpSeen.add(m[1]);
          }
        }
      }
      return out.join('\r\n');
    } catch (e) {
      return sdp;
    }
  }

  async function detectConnectionType() {
    if (!peerConnection) return;
    try {
      const stats = await peerConnection.getStats();
      let activePairId = null;
      let candidateType = 'unknown';
      let relayServer = '';
      let protocol = '';

      stats.forEach(report => {
        if (report.type === 'transport' && report.selectedCandidatePairId) {
          activePairId = report.selectedCandidatePairId;
        }
      });

      if (!activePairId) {
        stats.forEach(report => {
          if (report.type === 'candidate-pair' && (report.state === 'succeeded' || report.nominated)) {
            activePairId = report.id;
          }
        });
      }

      if (activePairId) {
        const pair = stats.get(activePairId);
        if (pair && pair.localCandidateId) {
          const local = stats.get(pair.localCandidateId);
          if (local) {
            candidateType = local.candidateType || 'unknown';
            protocol = local.protocol || '';
            if (local.relayProtocol) protocol = local.relayProtocol;
            if (local.url) relayServer = local.url;
          }
        }
      }

      let label = '';
      if (candidateType === 'relay') {
        const server = relayServer.replace(/^turns?:/, '').split(':')[0].split('?')[0];
        label = '🔄 TURN (' + (server || 'relay') + ', ' + protocol + ')';
      } else if (candidateType === 'srflx') {
        label = '⚡ STUN (P2P)';
      } else if (candidateType === 'host') {
        label = '🏠 Direct (LAN)';
      } else if (candidateType === 'prflx') {
        label = '⚡ P2P (peer-reflexive)';
      } else {
        label = '🔗 ' + candidateType;
      }

      baseRouteLabel = label;
      if (!fallbackActive) {
        camConnectionStatusText.textContent = label;
      }
    } catch (e) {
      baseRouteLabel = 'Камера активна';
      if (!fallbackActive) camConnectionStatusText.textContent = baseRouteLabel;
    }
  }

  function startStatsLoop() {
    stopStatsLoop();
    lastBytesReceived = 0;
    lastStatsTs = 0;
    let statsTicks = 0;
    let decodeReported = false;
    statsInterval = setInterval(async () => {
      const pc = peerConnection;
      if (!pc || pc.connectionState !== 'connected' || fallbackActive) return;
      statsTicks++;
      try {
        const stats = await pc.getStats();
        if (pc !== peerConnection || pc.connectionState !== 'connected' || fallbackActive) return;
        let fps = null;
        let width = null;
        let height = null;
        let mbps = null;
        let codecName = '';
        let framesDecoded = 0;
        let bytesRx = 0;
        let decoderImpl = '';
        stats.forEach(report => {
          if (report.type === 'inbound-rtp' && report.kind === 'video') {
            if (typeof report.framesPerSecond === 'number') fps = Math.round(report.framesPerSecond);
            if (typeof report.framesDecoded === 'number') framesDecoded = report.framesDecoded;
            if (typeof report.bytesReceived === 'number') bytesRx = report.bytesReceived;
            if (report.decoderImplementation) decoderImpl = report.decoderImplementation;
            if (report.codecId) {
              const cRep = stats.get(report.codecId);
              if (cRep && cRep.mimeType) codecName = cRep.mimeType.replace(/^video\//i, '');
            }
            if (report.frameWidth && report.frameHeight) {
              width = report.frameWidth;
              height = report.frameHeight;
            }
            if (typeof report.bytesReceived === 'number' && report.timestamp) {
              if (lastStatsTs > 0 && report.timestamp > lastStatsTs) {
                const dt = (report.timestamp - lastStatsTs) / 1000;
                const dbBytes = Math.max(0, report.bytesReceived - lastBytesReceived);
                mbps = ((dbBytes * 8) / dt / 1000000).toFixed(1);
              }
              lastBytesReceived = report.bytesReceived;
              lastStatsTs = report.timestamp;
            }
          }
        });
        if (!decodeReported && statsTicks >= 2) {
          if (framesDecoded === 0 && bytesRx > 50000) {
            decodeReported = true;
            reportCamTelemetry('error', 'cam-decode-zero', `codec=${codecName || '?'} dec=${decoderImpl || '?'} bytes=${bytesRx} fallbackVp8=${!forceVp8Fallback} fails=${h264FailCount}`);
            if (!forceVp8Fallback && !/vp8/i.test(codecName || '')) {
              forceVp8Fallback = true;
              h264FailCount++;
              toast('Временный переход на VP8 (автовозврат на H.264)...', 'info');
              requestView(false, true, true);
            }
          } else if (framesDecoded > 0 && (mbps !== null || statsTicks >= 4)) {
            decodeReported = true;
            const uvcInfo = lastRemoteUvcMode
              ? ` uvc=${lastRemoteUvcMode.w}x${lastRemoteUvcMode.h}${lastRemoteUvcMode.mjpeg ? 'M' : 'Y'}@${lastRemoteUvcMode.uvcFps}fps`
              : '';
            reportCamTelemetry('info', 'cam-video-ok', `codec=${codecName || '?'} ${width}x${height}@${fps}fps ${mbps || '0.0'}Mbps${uvcInfo}`);
            if (/h264/i.test(codecName || '')) {
              h264FailCount = 0;
              clearH264RetryTimer();
            } else if (forceVp8Fallback) {
              scheduleH264Recovery();
            }
          }
        }
        if (usbModeSelect && lastRemoteUvcMode && lastRemoteUvcMode.w && lastRemoteUvcMode.h) {
          const curVal = `${lastRemoteUvcMode.w}x${lastRemoteUvcMode.h}${lastRemoteUvcMode.mjpeg ? 'M' : 'Y'}`;
          for (let i = 0; i < usbModeSelect.options.length; i++) {
            if (usbModeSelect.options[i].value === curVal && usbModeSelect.value !== curVal) {
              usbModeSelect.value = curVal;
              break;
            }
          }
        }
        const parts = [baseRouteLabel];
        if (codecName) parts.push(codecName);
        if (width && height) parts.push(`${width}×${height}`);
        if (fps !== null) parts.push(`${fps} fps`);
        if (mbps !== null) parts.push(`${mbps} Мбит/с`);
        camConnectionStatusText.textContent = parts.join(' • ');
      } catch (e) {}
    }, 2000);
  }

  function stopStatsLoop() {
    if (statsInterval) {
      clearInterval(statsInterval);
      statsInterval = null;
    }
  }

  function sendCamHint() {
    if (window.MentorActiveTab !== 'camera') return;
    if (!currentCamId) return;
    const text = hintInput.value.trim();
    if (!text) return;

    const hint = { text: text, timestamp: Date.now(), id: 'camhint-' + Date.now() };

    const hintRef = db.ref('messages/to_student/' + currentCamId).push({
      type: 'new-hint',
      data: hint,
      timestamp: firebase.database.ServerValue.TIMESTAMP
    });
    setTimeout(() => { hintRef.remove().catch(() => {}); }, 45000);

    if (window.MentorSharedUI) window.MentorSharedUI.incrementHintsCount();

    const timeStr = new Date(hint.timestamp).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    const bubble = document.createElement('div');
    bubble.className = 'hint-bubble sent';
    bubble.id = 'mentor-hint-' + hint.id;
    bubble.style.position = 'relative';
    bubble.innerHTML = `
      <div style="padding-right: 20px;">${escapeHtml(hint.text)}</div>
      <div class="hint-time">${timeStr} · Телефон (TTS)</div>
      <button class="hint-delete-btn" style="position: absolute; top: 4px; right: 4px; background: none; border: none; color: #ff6b6b; cursor: pointer; font-size: 12px; padding: 2px;">✕</button>
    `;
    bubble.querySelector('.hint-delete-btn').addEventListener('click', () => {
      if (currentCamId) {
        const delRef = db.ref('messages/to_student/' + currentCamId).push({
          type: 'delete-hint',
          data: hint.id,
          timestamp: firebase.database.ServerValue.TIMESTAMP
        });
        setTimeout(() => { delRef.remove().catch(() => {}); }, 15000);
      }
      bubble.style.animation = 'fadeOut 0.25s ease forwards';
      setTimeout(() => bubble.remove(), 250);
    });
    hintsList.appendChild(bubble);
    hintsList.scrollTop = hintsList.scrollHeight;

    hintInput.value = '';
    hintInput.focus();
  }

  function startTimer() {
    sessionStartTime = Date.now();
    timerInterval = setInterval(() => {
      const elapsed = Date.now() - sessionStartTime;
      const h = String(Math.floor(elapsed / 3600000)).padStart(2, '0');
      const m = String(Math.floor((elapsed % 3600000) / 60000)).padStart(2, '0');
      const s = String(Math.floor((elapsed % 60000) / 1000)).padStart(2, '0');
      if (camSessionTimer) camSessionTimer.textContent = `${h}:${m}:${s}`;
    }, 1000);
  }

  init();
})();

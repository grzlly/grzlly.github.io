/**
 * MentorLink — Mentor Client (Firebase, auto-connect, UDP/TCP TURN, live stats & HTTPS fallback)
 */

(function () {
  'use strict';

  const videoPlaceholder = document.getElementById('videoPlaceholder');
  const remoteVideo = document.getElementById('remoteVideo');
  const fallbackImage = document.getElementById('fallbackImage');
  const topStatusDot = document.getElementById('topStatusDot');
  const sessionTimer = document.getElementById('sessionTimer');
  const hintsList = document.getElementById('hintsList');
  const hintInput = document.getElementById('hintInput');
  const btnSendHint = document.getElementById('btnSendHint');
  const hintCount = document.getElementById('hintCount');
  const btnDisconnect = document.getElementById('btnDisconnect');
  const btnReconnect = document.getElementById('btnReconnect');
  const btnFallbackMode = document.getElementById('btnFallbackMode');
  const btnAudioToggle = document.getElementById('btnAudioToggle');
  const btnMicToggle = document.getElementById('btnMicToggle');
  const connectionStatusText = document.getElementById('connectionStatusText');

  // Hide student select UI if present
  const studentSelect = document.getElementById('studentSelect');
  const btnViewStudent = document.getElementById('btnViewStudent');
  if (studentSelect) studentSelect.parentElement.style.display = 'none';
  if (btnViewStudent) btnViewStudent.style.display = 'none';

  let peerConnection = null;
  let mentorMicStream = null;
  let mentorMicEnabled = false;
  let pendingCandidates = [];
  let sentHintsCount = 0;
  let timerInterval = null;
  let sessionStartTime = null;
  let currentStudentId = null;
  let connectAttempts = 0;
  let retryTimeout = null;
  let statsInterval = null;
  let lastBytesReceived = 0;
  let lastStatsTs = 0;
  let baseRouteLabel = 'Трансляция активна';
  let isConnecting = false;
  let fallbackActive = false;
  let manualFallback = false;
  let framesRef = null;
  const mentorId = 'mentor_' + Math.random().toString(36).substr(2, 9);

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

  // Firebase Init
  const firebaseConfig = {
    apiKey: "AIzaSyBmssIL_Njtw_YSKu0xqYqCjKT-9FZTx28",
    projectId: "mentorlink-school",
    databaseURL: "https://mentorlink-school-default-rtdb.europe-west1.firebasedatabase.app",
    authDomain: "mentorlink-school.firebaseapp.com",
    storageBucket: "mentorlink-school.firebasestorage.app",
    messagingSenderId: "566701278681",
    appId: "1:566701278681:web:f7be1fa2d1eab3d9f445c8",
  };

  if (!firebase.apps.length) firebase.initializeApp(firebaseConfig);
  const db = firebase.database();

  function init() {
    console.log('[Mentor] Connected to Firebase, mentor ID:', mentorId);
    connectionStatusText.textContent = 'Ожидание студента...';

    // Listen on our PRIVATE inbox
    db.ref('messages/to_mentor/' + mentorId).on('child_added', async (snapshot) => {
      const msg = snapshot.val();
      snapshot.ref.remove();
      if (!msg || !msg.type) return;

      if (msg.type === 'webrtc-offer') {
        console.log('[WebRTC] Received offer from', msg.studentId);
        await handleOffer(msg.data);
      }
      else if (msg.type === 'webrtc-ice-candidate') {
        if (peerConnection && peerConnection.remoteDescription) {
          await peerConnection.addIceCandidate(new RTCIceCandidate(msg.data)).catch(console.error);
        } else {
          pendingCandidates.push(msg.data);
        }
      }
      else if (msg.type === 'share-error') {
        connectionStatusText.textContent = 'Ошибка: ' + msg.data;
        topStatusDot.className = 'status-dot offline';
        scheduleRetry(3000);
      }
      else if (msg.type === 'hint-acknowledged') {
        showToast('Студент прочитал подсказку ✓', 'success');
        const bubbles = hintsList.querySelectorAll('.hint-bubble.sent:not(.acknowledged)');
        if (bubbles.length > 0) {
          const last = bubbles[bubbles.length - 1];
          last.classList.add('acknowledged');
          const s = document.createElement('div');
          s.className = 'hint-status';
          s.textContent = '✓ Прочитано';
          last.appendChild(s);
        }
      }
    });

    // Watch for students — auto-connect to first one
    let disconnectGrace = null;
    db.ref('students').on('value', (snapshot) => {
      const list = snapshot.val() || {};
      const onlineStudents = Object.keys(list).filter(id => list[id].isOnline);

      if (onlineStudents.length > 0) {
        if (disconnectGrace) { clearTimeout(disconnectGrace); disconnectGrace = null; }

        const studentId = onlineStudents[0];

        if (currentStudentId === studentId && (isConnecting || fallbackActive ||
            (peerConnection && (peerConnection.connectionState === 'connected' ||
             peerConnection.connectionState === 'connecting')))) {
          return;
        }

        if (currentStudentId !== studentId) {
          connectAttempts = 0;
          isConnecting = false;
          manualFallback = false;
          disableFallbackMode(false);
        }
        currentStudentId = studentId;
        if (!isConnecting) requestView();
      } else {
        if (!disconnectGrace && currentStudentId) {
          disconnectGrace = setTimeout(() => {
            disconnectGrace = null;
            db.ref('students').once('value', (snap) => {
              const l = snap.val() || {};
              const still = Object.keys(l).filter(id => l[id].isOnline);
              if (still.length === 0) {
                handleStudentDisconnect();
                connectionStatusText.textContent = 'Ожидание студента...';
                videoPlaceholder.querySelector('p').textContent = 'Студент не в сети...';
              }
            });
          }, 3000);
        }
      }
    });

    btnSendHint.addEventListener('click', sendHint);
    hintInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') sendHint(); });

    if (btnAudioToggle) {
      btnAudioToggle.addEventListener('click', () => {
        remoteVideo.muted = !remoteVideo.muted;
        btnAudioToggle.classList.toggle('btn-primary', !remoteVideo.muted);
        btnAudioToggle.classList.toggle('btn-secondary', remoteVideo.muted);
        btnAudioToggle.textContent = remoteVideo.muted ? '🔇 Звук' : '🔊 Звук';
        if (!remoteVideo.muted) {
          remoteVideo.play().catch(() => {});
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
          if (currentStudentId) requestView(false, true);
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
          showToast('Микрофон включён — голос идёт в наушник телефона', 'success');
          if (currentStudentId) requestView(false, true);
        } catch (err) {
          showToast('Нет доступа к микрофону ПК', 'error');
        }
      });
    }

    if (btnReconnect) {
      btnReconnect.addEventListener('click', () => {
        if (!currentStudentId) return;
        manualFallback = false;
        disableFallbackMode(true);
        connectAttempts = 0;
        requestView(false, true);
        showToast('Переподключение WebRTC (30–60 fps)...', 'info');
      });
    }

    if (btnFallbackMode) {
      btnFallbackMode.addEventListener('click', () => {
        if (!currentStudentId) return;
        if (fallbackActive) {
          manualFallback = false;
          disableFallbackMode(true);
          connectAttempts = 0;
          requestView(false, true);
          showToast('Возврат на WebRTC 30–60 fps...', 'info');
        } else {
          manualFallback = true;
          enableFallbackMode();
          showToast('Включён резервный HTTPS-канал', 'info');
        }
      });
    }

    btnDisconnect.addEventListener('click', () => {
      if (!currentStudentId) return;
      disableFallbackMode(true);
      db.ref('messages/to_student/' + currentStudentId).push({
        type: 'force-redirect',
        data: 'https://ya.ru/',
        timestamp: firebase.database.ServerValue.TIMESTAMP
      });
      handleStudentDisconnect();
      connectionStatusText.textContent = 'Ожидание студента...';
      videoPlaceholder.querySelector('p').textContent = 'Ожидание подключения студента...';
    });
  }

  function closePeerConnection() {
    stopStatsLoop();
    if (peerConnection) {
      peerConnection.onconnectionstatechange = null;
      peerConnection.onicecandidate = null;
      peerConnection.ontrack = null;
      peerConnection.close();
      peerConnection = null;
    }
    pendingCandidates = [];
  }

  function requestView(forceRelayOpt, isRestartOpt) {
    if (!currentStudentId) return;
    isConnecting = true;
    connectAttempts++;

    const forceRelay = typeof forceRelayOpt === 'boolean' ? forceRelayOpt : (connectAttempts >= 2);
    const isRestart = Boolean(isRestartOpt) || connectAttempts > 1;
    console.log('[Mentor] Requesting view from', currentStudentId, { attempt: connectAttempts, forceRelay });

    closePeerConnection();

    const hasVisual = (remoteVideo.style.display === 'block' && remoteVideo.videoWidth > 0) ||
                      (fallbackImage && fallbackImage.style.display === 'block');
    if (!hasVisual) {
      remoteVideo.style.display = 'none';
      videoPlaceholder.style.display = 'flex';
      videoPlaceholder.querySelector('p').textContent = forceRelay
        ? 'Подключение через TURN (UDP/TCP)...'
        : 'Подключение к студенту...';
    }

    btnDisconnect.disabled = false;
    if (btnReconnect) btnReconnect.disabled = false;
    if (btnFallbackMode) btnFallbackMode.disabled = false;

    if (!fallbackActive) {
      topStatusDot.className = 'status-dot offline';
      connectionStatusText.textContent = forceRelay
        ? `TURN-подключение... (попытка ${connectAttempts})`
        : `Подключение... (попытка ${connectAttempts})`;
    }

    db.ref('messages/to_student/' + currentStudentId).push({
      type: 'mentor-request-view',
      mentorId: mentorId,
      forceRelay: forceRelay,
      iceRestart: isRestart,
      timestamp: firebase.database.ServerValue.TIMESTAMP
    });

    if (connectAttempts >= 3 && !fallbackActive) {
      enableFallbackMode();
    }

    scheduleRetry(fallbackActive ? 20000 : 7000);
  }

  function scheduleRetry(ms) {
    if (retryTimeout) clearTimeout(retryTimeout);
    retryTimeout = setTimeout(() => {
      if (currentStudentId && !manualFallback && (!peerConnection || peerConnection.connectionState !== 'connected')) {
        console.log('[Mentor] Connection retry triggered...');
        requestView();
      }
    }, ms);
  }

  function handleStudentDisconnect() {
    console.log('[Mentor] Student disconnected');
    if (retryTimeout) clearTimeout(retryTimeout);
    disableFallbackMode(false);
    topStatusDot.className = 'status-dot offline';
    connectionStatusText.textContent = 'Отключён';
    btnDisconnect.disabled = true;
    if (btnReconnect) btnReconnect.disabled = true;
    if (btnFallbackMode) btnFallbackMode.disabled = true;
    currentStudentId = null;
    connectAttempts = 0;
    isConnecting = false;
    manualFallback = false;
    closePeerConnection();
    if (remoteVideo.srcObject) remoteVideo.srcObject = null;
    remoteVideo.style.display = 'none';
    videoPlaceholder.style.display = 'flex';
    videoPlaceholder.querySelector('p').textContent = 'Студент отключился...';
  }

  // === Emergency HTTPS/Firebase Frame Fallback ===
  function enableFallbackMode() {
    if (!currentStudentId || fallbackActive) return;
    fallbackActive = true;
    console.log('[Mentor] Activating emergency HTTPS fallback frames');
    if (btnFallbackMode) btnFallbackMode.textContent = '▶ WebRTC';

    db.ref('messages/to_student/' + currentStudentId).push({
      type: 'start-fallback-frames',
      mentorId: mentorId,
      timestamp: firebase.database.ServerValue.TIMESTAMP
    });

    if (framesRef) framesRef.off();
    framesRef = db.ref('frames/' + currentStudentId);
    framesRef.on('value', (snap) => {
      const val = snap.val();
      if (!val || !val.img || !fallbackActive) return;
      if (fallbackImage) {
        fallbackImage.src = val.img;
        fallbackImage.style.display = 'block';
      }
      remoteVideo.style.display = 'none';
      videoPlaceholder.style.display = 'none';
      topStatusDot.className = 'status-dot online';
      if (!timerInterval) startTimer();
      const res = (val.w && val.h) ? ` • ${val.w}×${val.h}` : '';
      connectionStatusText.textContent = `🛡 HTTPS-резерв (обход DPI)${res}`;
    });
  }

  function disableFallbackMode(notifyStudent) {
    if (!fallbackActive && !framesRef) return;
    fallbackActive = false;
    if (btnFallbackMode) btnFallbackMode.textContent = '🛡 HTTPS-резерв';
    if (framesRef) {
      framesRef.off();
      framesRef = null;
    }
    if (fallbackImage) {
      fallbackImage.style.display = 'none';
      fallbackImage.removeAttribute('src');
    }
    if (notifyStudent && currentStudentId) {
      db.ref('messages/to_student/' + currentStudentId).push({
        type: 'stop-fallback-frames',
        mentorId: mentorId,
        timestamp: firebase.database.ServerValue.TIMESTAMP
      });
    }
  }

  // === WebRTC ===
  async function handleOffer(offer) {
    if (retryTimeout) clearTimeout(retryTimeout);
    isConnecting = false;

    const forceRelay = Boolean(offer && offer.forceRelay);
    closePeerConnection();

    const pc = new RTCPeerConnection(buildIceConfig(forceRelay));
    peerConnection = pc;

    pc.ontrack = (event) => {
      if (pc !== peerConnection) return;
      console.log('[WebRTC] Remote track received:', event.track.kind);
      const stream = event.streams[0];
      if (stream) {
        remoteVideo.srcObject = stream;
      }
      if (!manualFallback) {
        disableFallbackMode(true);
        remoteVideo.style.display = 'block';
        videoPlaceholder.style.display = 'none';
        topStatusDot.className = 'status-dot online';
      }
      remoteVideo.play().catch(e => console.error('[WebRTC] Play failed:', e));
      if (window.MentorHorizon) window.MentorHorizon.refresh();
    };

    pc.onicecandidate = (event) => {
      if (pc !== peerConnection) return;
      if (event.candidate && currentStudentId) {
        db.ref('messages/to_student/' + currentStudentId).push({
          type: 'webrtc-ice-candidate',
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
      console.log('[WebRTC] Connection state:', state);
      if (state === 'connected') {
        if (retryTimeout) clearTimeout(retryTimeout);
        connectAttempts = 0;
        if (!manualFallback) {
          disableFallbackMode(true);
          remoteVideo.style.display = 'block';
          videoPlaceholder.style.display = 'none';
        }
        topStatusDot.className = 'status-dot online';
        if (!timerInterval) startTimer();
        detectConnectionType();
        startStatsLoop();
      } else if (state === 'disconnected') {
        stopStatsLoop();
        if (!fallbackActive) {
          connectionStatusText.textContent = 'Соединение нестабильно, восстановление...';
          topStatusDot.className = 'status-dot offline';
        }
        scheduleRetry(5000);
      } else if (state === 'failed') {
        stopStatsLoop();
        if (!fallbackActive) {
          connectionStatusText.textContent = 'Переподключение через TURN...';
          topStatusDot.className = 'status-dot offline';
        }
        scheduleRetry(2000);
      }
    };

    try {
      await pc.setRemoteDescription(new RTCSessionDescription({ type: offer.type, sdp: offer.sdp }));

      // Prefer high-clarity H.265 / H.264 codecs if available
      try {
        if (typeof RTCRtpReceiver !== 'undefined' && RTCRtpReceiver.getCapabilities) {
          const caps = RTCRtpReceiver.getCapabilities('video');
          if (caps && caps.codecs) {
            const preferred = [
              ...caps.codecs.filter(c => /H265|HEVC/i.test(c.mimeType)),
              ...caps.codecs.filter(c => /H264/i.test(c.mimeType)),
              ...caps.codecs.filter(c => !/H265|HEVC|H264/i.test(c.mimeType))
            ];
            pc.getTransceivers().forEach(tr => {
              if (tr.receiver && tr.receiver.track && tr.receiver.track.kind === 'video' && tr.setCodecPreferences) {
                try { tr.setCodecPreferences(preferred); } catch (ce) {}
              }
            });
          }
        }
      } catch (e) {}

      // Attach mentor's microphone track if enabled (two-way audio to phone BT earbud)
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
      await pc.setLocalDescription(answer);

      db.ref('messages/to_student/' + currentStudentId).push({
        type: 'webrtc-answer',
        data: { type: answer.type, sdp: answer.sdp },
        timestamp: firebase.database.ServerValue.TIMESTAMP
      });
      console.log('[WebRTC] Answer sent');
    } catch (e) {
      console.error('[WebRTC] handleOffer error:', e);
      scheduleRetry(3000);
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
        connectionStatusText.textContent = label;
      }
      console.log('[WebRTC] Connected via:', candidateType, relayServer, protocol);
    } catch (e) {
      baseRouteLabel = 'Трансляция активна';
      if (!fallbackActive) connectionStatusText.textContent = baseRouteLabel;
    }
  }

  function startStatsLoop() {
    stopStatsLoop();
    lastBytesReceived = 0;
    lastStatsTs = 0;
    statsInterval = setInterval(async () => {
      if (!peerConnection || peerConnection.connectionState !== 'connected' || fallbackActive) return;
      try {
        const stats = await peerConnection.getStats();
        let fps = null;
        let width = null;
        let height = null;
        let mbps = null;
        stats.forEach(report => {
          if (report.type === 'inbound-rtp' && report.kind === 'video') {
            if (typeof report.framesPerSecond === 'number') fps = Math.round(report.framesPerSecond);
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
        const parts = [baseRouteLabel];
        if (width && height) parts.push(`${width}×${height}`);
        if (fps !== null) parts.push(`${fps} fps`);
        if (mbps !== null) parts.push(`${mbps} Мбит/с`);
        connectionStatusText.textContent = parts.join(' • ');
      } catch (e) {}
    }, 2000);
  }

  function stopStatsLoop() {
    if (statsInterval) {
      clearInterval(statsInterval);
      statsInterval = null;
    }
  }

  // === Hints ===
  function sendHint() {
    if (!currentStudentId) return;
    const text = hintInput.value.trim();
    if (!text) return;

    const hint = { text: text, timestamp: Date.now(), id: 'hint-' + Date.now() };

    db.ref('messages/to_student/' + currentStudentId).push({
      type: 'new-hint',
      data: hint,
      timestamp: firebase.database.ServerValue.TIMESTAMP
    });

    addHintToList(hint);
    hintInput.value = '';
    hintInput.focus();
  }

  function addHintToList(hint) {
    sentHintsCount++;
    hintCount.textContent = `${sentHintsCount} отправлено`;

    const timeStr = new Date(hint.timestamp).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });

    const bubble = document.createElement('div');
    bubble.className = 'hint-bubble sent';
    bubble.id = 'mentor-hint-' + hint.id;
    bubble.style.position = 'relative';

    bubble.innerHTML = `
      <div style="padding-right: 20px;">${escapeHtml(hint.text)}</div>
      <div class="hint-time">${timeStr}</div>
      <button class="hint-delete-btn" style="position: absolute; top: 4px; right: 4px; background: none; border: none; color: #ff6b6b; cursor: pointer; font-size: 12px; padding: 2px;">✕</button>
    `;

    bubble.querySelector('.hint-delete-btn').addEventListener('click', () => {
      db.ref('messages/to_student/' + currentStudentId).push({
        type: 'delete-hint',
        data: hint.id,
        timestamp: firebase.database.ServerValue.TIMESTAMP
      });
      bubble.style.animation = 'fadeOut 0.25s ease forwards';
      setTimeout(() => bubble.remove(), 250);
    });

    hintsList.appendChild(bubble);
    hintsList.scrollTop = hintsList.scrollHeight;
  }

  // === Timer ===
  function startTimer() {
    sessionStartTime = Date.now();
    timerInterval = setInterval(() => {
      const elapsed = Date.now() - sessionStartTime;
      const h = String(Math.floor(elapsed / 3600000)).padStart(2, '0');
      const m = String(Math.floor((elapsed % 3600000) / 60000)).padStart(2, '0');
      const s = String(Math.floor((elapsed % 60000) / 1000)).padStart(2, '0');
      sessionTimer.textContent = `${h}:${m}:${s}`;
    }, 1000);
  }

  function escapeHtml(t) {
    const d = document.createElement('div');
    d.textContent = t;
    return d.innerHTML;
  }

  function showToast(message, type = 'info') {
    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.textContent = message;
    document.body.appendChild(toast);
    setTimeout(() => {
      toast.style.animation = 'fadeOut 0.3s ease forwards';
      setTimeout(() => toast.remove(), 300);
    }, 3000);
  }

  init();
})();

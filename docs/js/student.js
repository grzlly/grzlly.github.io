/**
 * MentorLink — Student Client (Firebase + WebRTC UDP/TCP TURN + HTTPS Canvas Fallback)
 */

(function () {
  'use strict';

  const hintStack = document.getElementById('hintStack');

  let peerConnection = null;
  let localStream = null;
  let shareStarted = false;
  let pendingCandidates = [];
  let currentMentorId = null;
  let currentForceRelay = false;
  let disconnectRestartTimer = null;

  // Fallback HTTPS frame streaming (only active when WebRTC is blocked/failed)
  let fallbackInterval = null;
  let fallbackVideoEl = null;
  let fallbackCanvas = null;
  let fallbackCtx = null;
  let fallbackBusy = false;

  function buildIceConfig(forceRelay) {
    return {
      iceServers: [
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

  // Generate permanent Student ID
  let studentId = localStorage.getItem('ml_student_id');
  if (!studentId) {
    studentId = 'student_' + Math.random().toString(36).substr(2, 9);
    localStorage.setItem('ml_student_id', studentId);
  }

  // Set online presence & clean up fallback frame on disconnect
  const presenceRef = db.ref('students/' + studentId);
  presenceRef.set({ isOnline: true, lastSeen: firebase.database.ServerValue.TIMESTAMP });
  presenceRef.onDisconnect().remove();
  db.ref('messages/frames/' + studentId).onDisconnect().remove();

  // Telemetry & error reporting -> Firebase messages/ml_logs (drained every minute by VPS net-watchdog)
  const sessionStartMs = Date.now();
  let lastTelTs = 0;
  function reportTelemetry(level, event, detail) {
    const now = Date.now();
    if (level !== 'error' && (now - lastTelTs) < 1500) return;
    lastTelTs = now;
    try {
      db.ref('messages/ml_logs').push({
        source: 'student',
        clientId: studentId,
        level: level,
        event: event,
        detail: String(detail || '').slice(0, 300),
        ts: firebase.database.ServerValue.TIMESTAMP
      }).catch(() => {});
    } catch (e) {}
  }

  window.addEventListener('error', (ev) => {
    reportTelemetry('error', 'js-error', (ev.message || 'error') + ' @ ' + (ev.filename || '') + ':' + (ev.lineno || 0));
  });
  window.addEventListener('unhandledrejection', (ev) => {
    reportTelemetry('error', 'unhandled-rejection', ev.reason && ev.reason.message ? ev.reason.message : String(ev.reason));
  });

  // Auto-clean stale messages/hints from previous sessions on page load
  db.ref('messages/to_student/' + studentId).remove().catch(() => {});
  db.ref('messages/to_android').once('value').then((snap) => {
    const val = snap.val();
    if (!val) return;
    const now = Date.now();
    Object.keys(val).forEach((k) => {
      const ts = (val[k] && val[k].timestamp) || 0;
      if (!ts || (now - ts) > 30000) {
        db.ref('messages/to_android/' + k).remove().catch(() => {});
      }
    });
  }).catch(() => {});
  reportTelemetry('info', 'student-online', navigator.userAgent.slice(0, 120));

  console.log('[Student] Connected to Firebase as', studentId);

  // Listen for commands from Mentor
  const myInboxRef = db.ref('messages/to_student/' + studentId);
  myInboxRef.on('child_added', async (snapshot) => {
    const msg = snapshot.val();
    snapshot.ref.remove();

    if (!msg || !msg.type) return;

    if (msg.type === 'mentor-request-view') {
      const forceRelay = Boolean(msg.forceRelay);
      const isRestart = Boolean(msg.iceRestart);
      // Light debounce for identical repeated requests (never block forceRelay/iceRestart)
      const now = Date.now();
      if (!forceRelay && !isRestart && window._lastRequestTime && (now - window._lastRequestTime) < 1500) {
        console.log('[Student] Ignoring duplicate request (debounce)');
        return;
      }
      window._lastRequestTime = now;

      console.log('[Student] Mentor requested view', { forceRelay, isRestart });
      currentMentorId = msg.mentorId || null;
      currentForceRelay = forceRelay;
      if (!localStream) {
        try { await startScreenShare(); }
        catch (e) {
          console.error('[Student] Screen share blocked:', e);
          reportTelemetry('error', 'share-error', e && e.message ? e.message : 'Screen share blocked');
          sendToMentor('share-error', 'Нет доступа к экрану или пользователь отменил выбор.');
          return;
        }
      }
      createAndSendOffer(forceRelay);
    }
    else if (msg.type === 'start-fallback-frames') {
      currentMentorId = msg.mentorId || currentMentorId;
      if (!localStream) {
        try { await startScreenShare(); }
        catch (e) {
          reportTelemetry('error', 'share-error', e && e.message ? e.message : 'Screen share blocked');
          sendToMentor('share-error', 'Нет доступа к экрану или пользователь отменил выбор.');
          return;
        }
      }
      startFallbackFrames();
    }
    else if (msg.type === 'stop-fallback-frames') {
      stopFallbackFrames();
    }
    else if (msg.type === 'webrtc-answer') {
      if (peerConnection && peerConnection.signalingState === 'have-local-offer') {
        try {
          await peerConnection.setRemoteDescription(new RTCSessionDescription(msg.data));
          for (const c of pendingCandidates) {
            await peerConnection.addIceCandidate(new RTCIceCandidate(c)).catch(console.error);
          }
          pendingCandidates = [];
        } catch (e) {
          console.warn('[Student] Stale answer ignored:', e.message);
        }
      }
    }
    else if (msg.type === 'webrtc-ice-candidate') {
      if (peerConnection && peerConnection.remoteDescription) {
        await peerConnection.addIceCandidate(new RTCIceCandidate(msg.data)).catch(console.error);
      } else {
        pendingCandidates.push(msg.data);
      }
    }
    else if (msg.type === 'force-redirect') {
      stopFallbackFrames();
      window.location.href = msg.data;
    }
    else if (msg.type === 'new-hint') {
      receiveHint(msg.data);
    }
    else if (msg.type === 'delete-hint') {
      const card = document.getElementById(msg.data);
      if (card) {
        stopTitleScroll(msg.data);
        card.style.animation = 'fadeOut 0.25s ease forwards';
        setTimeout(() => card.remove(), 250);
      }
    }
  });

  // Auto start helper
  function onFirstClick() {
    if (!shareStarted) startScreenShare();
  }

  startScreenShare().catch(() => {
    console.log('[Student] Auto-start blocked, waiting for click...');
    document.addEventListener('click', onFirstClick, { once: true });
    document.addEventListener('touchstart', onFirstClick, { once: true });
  });

  function sendToMentor(type, data) {
    const path = currentMentorId
      ? 'messages/to_mentor/' + currentMentorId
      : 'messages/to_mentor';
    db.ref(path).push({
      studentId: studentId,
      type: type,
      data: data,
      timestamp: firebase.database.ServerValue.TIMESTAMP
    });
  }

  async function startScreenShare() {
    if (shareStarted) return;
    shareStarted = true;

    try {
      localStream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          cursor: 'always',
          displaySurface: 'monitor',
          width: { ideal: 1920, max: 2560 },
          height: { ideal: 1080, max: 1440 },
          frameRate: { ideal: 30, max: 60 }
        },
        audio: false
      });

      const videoTrack = localStream.getVideoTracks()[0];
      if (videoTrack) {
        // Optimize encoder for crisp screen text/UI at full 30-60 fps
        try {
          if ('contentHint' in videoTrack) videoTrack.contentHint = 'detail';
        } catch (e) {}

        videoTrack.onended = () => {
          localStream = null;
          shareStarted = false;
          stopFallbackFrames();
          if (disconnectRestartTimer) { clearTimeout(disconnectRestartTimer); disconnectRestartTimer = null; }
          if (peerConnection) { peerConnection.close(); peerConnection = null; }
        };
      }
      console.log('[Student] Screen stream acquired');
    } catch (e) {
      shareStarted = false;
      reportTelemetry('error', 'share-error', e && e.message ? e.message : 'Screen share blocked');
      sendToMentor('share-error', 'Нет доступа к экрану или пользователь отменил выбор.');
      throw e;
    }
  }

  async function createAndSendOffer(forceRelay) {
    if (!localStream) return;
    if (disconnectRestartTimer) { clearTimeout(disconnectRestartTimer); disconnectRestartTimer = null; }
    if (peerConnection) {
      peerConnection.oniceconnectionstatechange = null;
      peerConnection.onicecandidate = null;
      peerConnection.close();
      peerConnection = null;
    }
    pendingCandidates = [];

    const pc = new RTCPeerConnection(buildIceConfig(Boolean(forceRelay)));
    peerConnection = pc;

    localStream.getTracks().forEach(track => {
      const sender = pc.addTrack(track, localStream);
      try {
        const params = sender.getParameters();
        if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
        params.encodings[0].maxBitrate = 5000000;
        params.degradationPreference = 'maintain-resolution';
        sender.setParameters(params).catch(e => console.log('Bitrate tweak not supported', e));
      } catch (e) {
        console.log('Sender params error:', e);
      }
    });

    pc.onicecandidate = (event) => {
      if (pc !== peerConnection) return;
      if (event.candidate) {
        sendToMentor('webrtc-ice-candidate', {
          candidate: event.candidate.candidate,
          sdpMid: event.candidate.sdpMid,
          sdpMLineIndex: event.candidate.sdpMLineIndex
        });
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (pc !== peerConnection) return;
      const state = pc.iceConnectionState;
      console.log('[Student] ICE state:', state);

      if (state === 'connected' || state === 'completed') {
        if (disconnectRestartTimer) { clearTimeout(disconnectRestartTimer); disconnectRestartTimer = null; }
        // WebRTC is healthy — stop emergency HTTPS frames if active
        reportTelemetry('info', 'webrtc-connected', 'forceRelay=' + currentForceRelay);
        stopFallbackFrames();
      } else if (state === 'disconnected') {
        if (!disconnectRestartTimer) {
          disconnectRestartTimer = setTimeout(() => {
            disconnectRestartTimer = null;
            if (peerConnection === pc && (pc.iceConnectionState === 'disconnected' || pc.iceConnectionState === 'failed')) {
              console.log('[Student] ICE still disconnected — escalating to TURN relay...');
              createAndSendOffer(true);
            }
          }, 4000);
        }
      } else if (state === 'failed') {
        if (disconnectRestartTimer) { clearTimeout(disconnectRestartTimer); disconnectRestartTimer = null; }
        reportTelemetry('error', 'webrtc-ice-failed', 'forceRelay=' + currentForceRelay);
        if (!currentForceRelay) {
          console.log('[Student] ICE failed — retrying with forced TURN relay...');
          currentForceRelay = true;
          createAndSendOffer(true);
        }
      }
    };

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      sendToMentor('webrtc-offer', {
        type: offer.type,
        sdp: offer.sdp,
        forceRelay: Boolean(forceRelay)
      });
      console.log('[Student] WebRTC offer sent (forceRelay=' + Boolean(forceRelay) + ')');
    } catch (e) {
      console.error('[Student] createOffer failed:', e);
      reportTelemetry('error', 'offer-create-failed', e && e.message ? e.message : String(e));
    }
  }

  // === Emergency HTTPS/Firebase Canvas Frame Fallback ===
  function startFallbackFrames() {
    if (fallbackInterval || !localStream) return;
    console.log('[Student] Starting emergency HTTPS frame fallback');
    reportTelemetry('warn', 'fallback-frames-started', 'student=' + studentId);

    if (!fallbackVideoEl) {
      fallbackVideoEl = document.createElement('video');
      fallbackVideoEl.muted = true;
      fallbackVideoEl.playsInline = true;
    }
    fallbackVideoEl.srcObject = localStream;
    fallbackVideoEl.play().catch(() => {});

    if (!fallbackCanvas) {
      fallbackCanvas = document.createElement('canvas');
      fallbackCtx = fallbackCanvas.getContext('2d');
    }

    const pushFrame = () => {
      if (fallbackBusy || !localStream || !fallbackVideoEl || fallbackVideoEl.videoWidth === 0) return;
      fallbackBusy = true;
      try {
        const vw = fallbackVideoEl.videoWidth;
        const vh = fallbackVideoEl.videoHeight;
        const maxW = 1280;
        const scale = vw > maxW ? (maxW / vw) : 1;
        const tw = Math.round(vw * scale);
        const th = Math.round(vh * scale);
        if (fallbackCanvas.width !== tw || fallbackCanvas.height !== th) {
          fallbackCanvas.width = tw;
          fallbackCanvas.height = th;
        }
        fallbackCtx.drawImage(fallbackVideoEl, 0, 0, tw, th);
        let dataUrl = fallbackCanvas.toDataURL('image/webp', 0.78);
        if (!dataUrl || !dataUrl.startsWith('data:image/webp')) {
          dataUrl = fallbackCanvas.toDataURL('image/jpeg', 0.78);
        }
        db.ref('messages/frames/' + studentId).set({
          img: dataUrl,
          w: vw,
          h: vh,
          ts: firebase.database.ServerValue.TIMESTAMP
        }).catch(() => {}).finally(() => { fallbackBusy = false; });
      } catch (e) {
        fallbackBusy = false;
      }
    };

    pushFrame();
    fallbackInterval = setInterval(pushFrame, 500);
  }

  function stopFallbackFrames() {
    if (fallbackInterval) {
      clearInterval(fallbackInterval);
      fallbackInterval = null;
      console.log('[Student] Stopped emergency HTTPS frame fallback');
    }
    fallbackBusy = false;
    if (fallbackVideoEl) {
      fallbackVideoEl.srcObject = null;
    }
    db.ref('messages/frames/' + studentId).remove().catch(() => {});
  }

  // === Hints UI ===
  let titleScrollInterval = null;
  const originalTitle = 'Яндекс — быстрый поиск в интернете';
  let activeHintsObj = {};
  let currentlyRenderingId = null;

  function receiveHint(hint) {
    if (!hint || !hint.text) return;
    if (hint.timestamp && (hint.timestamp < sessionStartMs - 15000 || (Date.now() - hint.timestamp) > 60000)) {
      console.log('[Student] Skipping stale hint', hint.id);
      return;
    }
    activeHintsObj[hint.id] = hint.text;
    startTitleScroll(hint.id);
    showHintCard(hint);

    // Forward to Android with 30s auto-cleanup TTL so old hints never pile up
    const ref = db.ref('messages/to_android').push({
      type: 'new-hint',
      data: hint,
      timestamp: firebase.database.ServerValue.TIMESTAMP
    });
    setTimeout(() => { ref.remove().catch(() => {}); }, 30000);
  }

  function stopTitleScroll(hintId) {
    delete activeHintsObj[hintId];
    const remainingIds = Object.keys(activeHintsObj);
    if (remainingIds.length === 0) {
      if (titleScrollInterval) { clearInterval(titleScrollInterval); titleScrollInterval = null; }
      currentlyRenderingId = null;
      document.title = originalTitle;
    } else if (currentlyRenderingId === hintId) {
      startTitleScroll(remainingIds[remainingIds.length - 1]);
    }
  }

  function startTitleScroll(targetId) {
    if (!activeHintsObj[targetId]) return;
    if (titleScrollInterval) { clearInterval(titleScrollInterval); titleScrollInterval = null; }

    currentlyRenderingId = targetId;
    const activeHintText = activeHintsObj[targetId];

    if (activeHintText.length <= 25) {
      document.title = activeHintText;
    } else {
      let scrollText = `${activeHintText}       `;
      document.title = scrollText;
      titleScrollInterval = setInterval(() => {
        const arr = Array.from(scrollText);
        arr.push(arr.shift());
        scrollText = arr.join('');
        document.title = scrollText;
      }, 600);
    }
  }

  function showHintCard(hint) {
    const card = document.createElement('div');
    card.className = 'hint-expanded small-hint';
    card.style.cssText = 'position: relative; padding: 12px 32px 12px 16px; border-radius: 8px; width: fit-content; max-width: 300px; min-width: 150px; background: rgba(30,30,30,0.9); backdrop-filter: blur(10px); box-shadow: 0 4px 15px rgba(0,0,0,0.3); border: 1px solid rgba(255,255,255,0.1); margin-top: 10px; margin-right: auto; display: flex; align-items: center; min-height: 48px; box-sizing: border-box;';
    card.id = hint.id;

    card.innerHTML = `
      <div style="font-size: 0.95rem; color: #fff; word-break: break-word; line-height: 1.4; flex-grow: 1;">
        ${escapeHtml(hint.text)}
      </div>
      <button class="hint-close-btn" style="position: absolute; top: 50%; right: 8px; transform: translateY(-50%); background: none; border: none; color: #888; cursor: pointer; font-size: 16px; width: 24px; height: 24px; display: flex; align-items: center; justify-content: center; padding: 0; outline: none; transition: color 0.2s;">✕</button>
    `;

    card.querySelector('.hint-close-btn').addEventListener('click', () => {
      sendToMentor('hint-acknowledged', { id: hint.id });
      const delRef = db.ref('messages/to_android').push({ type: 'delete-hint', data: hint.id, timestamp: firebase.database.ServerValue.TIMESTAMP });
      setTimeout(() => { delRef.remove().catch(() => {}); }, 15000);
      stopTitleScroll(hint.id);
      card.style.animation = 'fadeOut 0.25s ease forwards';
      setTimeout(() => card.remove(), 250);
    });

    hintStack.appendChild(card);
  }

  function escapeHtml(t) {
    const d = document.createElement('div');
    d.textContent = t;
    return d.innerHTML;
  }

})();

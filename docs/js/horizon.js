/**
 * MentorLink — AI Auto-Horizon (Sobel+Kalman / PP-LCNet DocOri / GeoCalib ECCV 2024) + Sharpness + Zoom/Pan
 */
(function () {
  'use strict';

  const ORT_CDN = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/ort.all.min.js';
  const ORT_WASM_BASE = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/';
  const DOC_ORI_URL = 'https://huggingface.co/marsena/paddleocr-onnx-models/resolve/main/PP-LCNet_x1_0_doc_ori_infer.onnx';
  const GEOCALIB_URL = 'https://huggingface.co/mprib/geocalib-fields-onnx/resolve/d6679bcfd0037829c6d8543a90efc54fd7c934d3/geocalib_fields.onnx';
  const MODEL_CACHE_NAME = 'mentorlink-ai-models-v1';

  const videoArea = document.getElementById('camVideoArea');
  const remoteVideo = document.getElementById('camRemoteVideo');
  const fallbackImage = document.getElementById('camFallbackImage');

  const btnRotLeft = document.getElementById('btnRotLeft');
  const btnRotRight = document.getElementById('btnRotRight');
  const btnRotReset = document.getElementById('btnRotReset');
  const btnHorizonLock = document.getElementById('btnHorizonLock');
  const horizonModeSelect = document.getElementById('horizonModeSelect');
  const horizonAngleBadge = document.getElementById('horizonAngleBadge');
  const horizonStatusText = document.getElementById('horizonStatusText');
  const btnSharpen = document.getElementById('btnSharpen');
  const btnZoomReset = document.getElementById('btnZoomReset');

  // Transform state
  let baseAngleDeg = 0;        // Manual 90° increments or DocOri quadrant
  let fineAngleDeg = 0;        // Smooth Kalman-filtered offset (-180..180 for GeoCalib, -45..45 for fast/docori)
  let displayAngleDeg = 0;     // Continuous unwrapped angle for smooth CSS rotation
  let horizonMode = 'off';     // 'off' | 'fast' | 'docori' | 'geocalib'
  let angleLocked = false;
  let sharpenEnabled = false;

  // Zoom & pan state
  let zoomScale = 1.0;
  let panX = 0;
  let panY = 0;
  let isDragging = false;
  let dragStartX = 0;
  let dragStartY = 0;

  // 1D Kalman / damped filter state
  let kalmanAngle = 0;
  let kalmanP = 10.0;
  const KALMAN_Q = 0.65;
  const KALMAN_R = 4.5;
  const DEADBAND_DEG = 1.2;

  // AI sessions
  let ortLoaded = false;
  let docOriSession = null;
  let geoCalibSession = null;
  let aiBusy = false;
  let lastAiRunTs = 0;
  let lastDocOriCandidate = null;
  let docOriStreak = 0;

  // Offscreen canvases for frame extraction
  const gradCanvas = document.createElement('canvas');
  const gradCtx = gradCanvas.getContext('2d', { willReadFrequently: true });
  const aiCanvas = document.createElement('canvas');
  const aiCtx = aiCanvas.getContext('2d', { willReadFrequently: true });

  let fastLoopTimer = null;

  function setStatus(msg) {
    if (horizonStatusText) horizonStatusText.textContent = msg;
  }

  function normAngle180(deg) {
    let a = ((deg + 180) % 360 + 360) % 360 - 180;
    return a;
  }

  function getActiveMediaEl() {
    if (videoArea && videoArea.style.display === 'none') return null;
    if (remoteVideo && remoteVideo.style.display === 'block' && remoteVideo.videoWidth > 0) {
      return { el: remoteVideo, w: remoteVideo.videoWidth, h: remoteVideo.videoHeight };
    }
    if (fallbackImage && fallbackImage.style.display === 'block' && fallbackImage.naturalWidth > 0) {
      return { el: fallbackImage, w: fallbackImage.naturalWidth, h: fallbackImage.naturalHeight };
    }
    return null;
  }

  function applyTransform() {
    const media = getActiveMediaEl();
    const targetDeg = (horizonMode === 'geocalib')
      ? fineAngleDeg
      : (baseAngleDeg + fineAngleDeg);

    // Shortest angular delta for smooth unwrapping
    const delta = normAngle180(targetDeg - displayAngleDeg);
    displayAngleDeg += delta;

    // Compute auto-fit scale so rotated media fits cleanly inside #videoArea
    let fitScale = 1.0;
    if (media && videoArea) {
      const cw = videoArea.clientWidth || 1280;
      const ch = videoArea.clientHeight || 720;
      const mediaAspect = media.w / media.h;
      const boxAspect = cw / ch;
      let rw, rh;
      if (mediaAspect > boxAspect) {
        rw = cw;
        rh = cw / mediaAspect;
      } else {
        rh = ch;
        rw = ch * mediaAspect;
      }
      const rad = (displayAngleDeg * Math.PI) / 180;
      const absCos = Math.abs(Math.cos(rad));
      const absSin = Math.abs(Math.sin(rad));
      const rotW = rw * absCos + rh * absSin;
      const rotH = rw * absSin + rh * absCos;
      if (rotW > 0 && rotH > 0) {
        fitScale = Math.min(cw / rotW, ch / rotH);
      }
    }

    const finalScale = fitScale * zoomScale;
    const transformStr = `translate(${panX.toFixed(1)}px, ${panY.toFixed(1)}px) rotate(${displayAngleDeg.toFixed(2)}deg) scale(${finalScale.toFixed(4)})`;
    const filterStr = sharpenEnabled ? 'url(#mlSharpenFilter) contrast(1.06)' : 'none';

    [remoteVideo, fallbackImage].forEach(el => {
      if (!el) return;
      el.style.transform = transformStr;
      el.style.filter = filterStr;
    });

    if (horizonAngleBadge) {
      const shown = normAngle180(displayAngleDeg);
      horizonAngleBadge.textContent = `${shown >= 0 ? '+' : ''}${shown.toFixed(1)}°`;
    }
    if (btnZoomReset) {
      btnZoomReset.textContent = `🔍 ${zoomScale.toFixed(1)}×`;
    }
  }

  function updateKalman(measuredDeg, confidence) {
    const err = normAngle180(measuredDeg - kalmanAngle);
    if (Math.abs(err) < DEADBAND_DEG) return;
    const confScale = Math.max(0.25, Math.min(1.0, confidence || 0.7));
    const R = KALMAN_R / confScale;
    kalmanP += KALMAN_Q;
    const K = kalmanP / (kalmanP + R);
    kalmanAngle = normAngle180(kalmanAngle + K * err);
    kalmanP = (1 - K) * kalmanP;
    fineAngleDeg = kalmanAngle;
    applyTransform();
  }

  // =========================================================================
  // 1. Fast Gradient Orientation Histogram (Sobel, mod 90°, 2-4ms/frame)
  // =========================================================================
  function estimateFineTiltSobel(media) {
    const tw = 240;
    const th = Math.max(96, Math.round((tw * media.h) / media.w));
    if (gradCanvas.width !== tw || gradCanvas.height !== th) {
      gradCanvas.width = tw;
      gradCanvas.height = th;
    }

    gradCtx.save();
    gradCtx.clearRect(0, 0, tw, th);
    if (baseAngleDeg % 360 !== 0) {
      gradCtx.translate(tw / 2, th / 2);
      gradCtx.rotate((baseAngleDeg * Math.PI) / 180);
      gradCtx.drawImage(media.el, -tw / 2, -th / 2, tw, th);
    } else {
      gradCtx.drawImage(media.el, 0, 0, tw, th);
    }
    gradCtx.restore();

    const imgData = gradCtx.getImageData(0, 0, tw, th).data;
    const gray = new Float32Array(tw * th);
    for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
      gray[i] = 0.299 * imgData[p] + 0.587 * imgData[p + 1] + 0.114 * imgData[p + 2];
    }

    const BINS = 180;
    const hist = new Float32Array(BINS);
    let totalWeight = 0;

    for (let y = 2; y < th - 2; y++) {
      const row = y * tw;
      for (let x = 2; x < tw - 2; x++) {
        const idx = row + x;
        const gx = -gray[idx - tw - 1] + gray[idx - tw + 1]
                   - 2 * gray[idx - 1] + 2 * gray[idx + 1]
                   - gray[idx + tw - 1] + gray[idx + tw + 1];
        const gy = -gray[idx - tw - 1] - 2 * gray[idx - tw] - gray[idx - tw + 1]
                   + gray[idx + tw - 1] + 2 * gray[idx + tw] + gray[idx + tw + 1];
        const mag = Math.hypot(gx, gy);
        if (mag < 42) continue;

        let deg = (Math.atan2(gy, gx) * 180) / Math.PI;
        deg = ((deg % 90) + 90) % 90;
        if (deg >= 45) deg -= 90;

        const bin = Math.floor((deg + 45) * 2) % BINS;
        const w = mag * mag;
        hist[bin] += w;
        totalWeight += w;
      }
    }

    if (totalWeight < 1e5) return null;

    let bestBin = 0;
    let bestVal = -1;
    for (let i = 0; i < BINS; i++) {
      const prev = hist[(i - 1 + BINS) % BINS];
      const curr = hist[i];
      const next = hist[(i + 1) % BINS];
      const sm = 0.25 * prev + 0.5 * curr + 0.25 * next;
      if (sm > bestVal) {
        bestVal = sm;
        bestBin = i;
      }
    }

    const avgBin = totalWeight / BINS;
    const peakRatio = bestVal / (avgBin + 1e-6);
    if (peakRatio < 2.2) return null;

    const yL = hist[(bestBin - 1 + BINS) % BINS];
    const yC = hist[bestBin];
    const yR = hist[(bestBin + 1) % BINS];
    const denom = (yL - 2 * yC + yR);
    const shift = Math.abs(denom) > 1e-6 ? 0.5 * (yL - yR) / denom : 0;
    const dominantEdgeDeg = ((bestBin + Math.max(-0.5, Math.min(0.5, shift))) / 2) - 45;

    return {
      angleDeg: -dominantEdgeDeg,
      confidence: Math.min(1.0, (peakRatio - 2.0) / 6.0)
    };
  }

  // =========================================================================
  // 2. ONNX Runtime Web Loader + Cache API Model Fetcher
  // =========================================================================
  function loadOrtScript() {
    if (ortLoaded && window.ort) return Promise.resolve(window.ort);
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = ORT_CDN;
      s.onload = () => {
        if (window.ort) {
          window.ort.env.wasm.wasmPaths = ORT_WASM_BASE;
          window.ort.env.wasm.numThreads = 1;
          ortLoaded = true;
          resolve(window.ort);
        } else {
          reject(new Error('ORT loaded but window.ort missing'));
        }
      };
      s.onerror = () => reject(new Error('Не удалось загрузить onnxruntime-web'));
      document.head.appendChild(s);
    });
  }

  async function fetchModelBuffer(url, label) {
    try {
      if ('caches' in window) {
        const cache = await caches.open(MODEL_CACHE_NAME);
        const cached = await cache.match(url);
        if (cached) {
          setStatus(`${label}: из кэша...`);
          return await cached.arrayBuffer();
        }
      }
    } catch (e) {}

    setStatus(`${label}: загрузка...`);
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const total = Number(resp.headers.get('content-length') || 0);
    let buf;
    if (resp.body && total > 0) {
      const reader = resp.body.getReader();
      const chunks = [];
      let received = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        received += value.length;
        const pct = Math.round((received / total) * 100);
        setStatus(`${label}: ${pct}% (${(received / 1048576).toFixed(1)} МБ)`);
      }
      const combined = new Uint8Array(received);
      let off = 0;
      for (const ch of chunks) {
        combined.set(ch, off);
        off += ch.length;
      }
      buf = combined.buffer;
    } else {
      buf = await resp.arrayBuffer();
    }

    try {
      if ('caches' in window) {
        const cache = await caches.open(MODEL_CACHE_NAME);
        await cache.put(url, new Response(buf.slice(0), { headers: { 'Content-Type': 'application/octet-stream' } }));
      }
    } catch (e) {}
    return buf;
  }

  async function createOrtSession(url, label) {
    const ort = await loadOrtScript();
    const buffer = await fetchModelBuffer(url, label);
    setStatus(`${label}: запуск GPU/WASM...`);
    const providers = ('gpu' in navigator) ? ['webgpu', 'wasm'] : ['wasm'];
    try {
      const sess = await ort.InferenceSession.create(buffer, { executionProviders: providers });
      setStatus(`${label}: готов (${providers[0].toUpperCase()})`);
      return sess;
    } catch (e) {
      const sess = await ort.InferenceSession.create(buffer, { executionProviders: ['wasm'] });
      setStatus(`${label}: готов (WASM)`);
      return sess;
    }
  }

  // =========================================================================
  // 3. PP-LCNet_x1_0_doc_ori (0°/90°/180°/270° screen/text orientation)
  // =========================================================================
  async function runDocOriInference(media) {
    if (!docOriSession) {
      docOriSession = await createOrtSession(DOC_ORI_URL, 'DocOri 6.5МБ');
    }
    const sz = 224;
    aiCanvas.width = sz;
    aiCanvas.height = sz;
    aiCtx.drawImage(media.el, 0, 0, sz, sz);
    const data = aiCtx.getImageData(0, 0, sz, sz).data;
    const plane = sz * sz;
    const input = new Float32Array(3 * plane);
    const mean = [0.485, 0.456, 0.406];
    const std = [0.229, 0.224, 0.225];
    for (let i = 0, p = 0; i < plane; i++, p += 4) {
      input[i] = (data[p] / 255 - mean[0]) / std[0];
      input[plane + i] = (data[p + 1] / 255 - mean[1]) / std[1];
      input[2 * plane + i] = (data[p + 2] / 255 - mean[2]) / std[2];
    }

    const inputName = docOriSession.inputNames[0];
    const tensor = new window.ort.Tensor('float32', input, [1, 3, sz, sz]);
    const out = await docOriSession.run({ [inputName]: tensor });
    const logits = out[docOriSession.outputNames[0]].data;

    let maxLogit = -Infinity;
    for (let i = 0; i < 4; i++) if (logits[i] > maxLogit) maxLogit = logits[i];
    const exps = [0, 1, 2, 3].map(i => Math.exp(logits[i] - maxLogit));
    const sumExp = exps.reduce((a, b) => a + b, 0);
    let bestIdx = 0;
    let bestProb = 0;
    for (let i = 0; i < 4; i++) {
      const pr = exps[i] / sumExp;
      if (pr > bestProb) { bestProb = pr; bestIdx = i; }
    }
    const detectedCwDeg = [0, 90, 180, 270][bestIdx];
    const fixDeg = (360 - detectedCwDeg) % 360;
    return { fixDeg, confidence: bestProb };
  }

  // =========================================================================
  // 4. GeoCalib (ECCV 2024 ETH Zurich) — Dense up_field -> 360° roll
  // =========================================================================
  async function runGeoCalibInference(media) {
    if (!geoCalibSession) {
      geoCalibSession = await createOrtSession(GEOCALIB_URL, 'GeoCalib 113МБ');
    }
    const aspect = media.w / media.h;
    let tw, th;
    if (aspect >= 1) {
      th = 192;
      tw = Math.max(192, Math.round((th * aspect) / 32) * 32);
      if (tw > 352) tw = 352;
    } else {
      tw = 192;
      th = Math.max(192, Math.round((tw / aspect) / 32) * 32);
      if (th > 352) th = 352;
    }

    aiCanvas.width = tw;
    aiCanvas.height = th;
    aiCtx.drawImage(media.el, 0, 0, tw, th);
    const data = aiCtx.getImageData(0, 0, tw, th).data;
    const plane = tw * th;
    const input = new Float32Array(3 * plane);
    for (let i = 0, p = 0; i < plane; i++, p += 4) {
      input[i] = data[p] / 255;
      input[plane + i] = data[p + 1] / 255;
      input[2 * plane + i] = data[p + 2] / 255;
    }

    const tensor = new window.ort.Tensor('float32', input, [1, 3, th, tw]);
    const out = await geoCalibSession.run({ image: tensor });
    const upField = out.up_field.data;
    const upConf = out.up_confidence.data;

    let sumX = 0;
    let sumY = 0;
    let sumW = 0;
    for (let i = 0; i < plane; i++) {
      const w = Math.max(0.01, upConf[i]);
      sumX += upField[i] * w;
      sumY += upField[plane + i] * w;
      sumW += w;
    }
    if (sumW <= 0) return null;
    const ux = sumX / sumW;
    const uy = sumY / sumW;
    const mag = Math.hypot(ux, uy);
    if (mag < 0.15) return null;

    const cssAngleDeg = (Math.atan2(-ux, -uy) * 180) / Math.PI;
    return { angleDeg: cssAngleDeg, confidence: Math.min(1.0, mag) };
  }

  // =========================================================================
  // 5. Main Processing Loop
  // =========================================================================
  async function tickHorizon() {
    if (horizonMode === 'off' || angleLocked) return;
    const media = getActiveMediaEl();
    if (!media) return;

    if (horizonMode === 'fast') {
      const res = estimateFineTiltSobel(media);
      if (res) updateKalman(res.angleDeg, res.confidence);
      return;
    }

    if (horizonMode === 'docori') {
      const fine = estimateFineTiltSobel(media);
      if (fine) updateKalman(fine.angleDeg, fine.confidence);

      const now = Date.now();
      if (!aiBusy && (now - lastAiRunTs) > 1200) {
        aiBusy = true;
        lastAiRunTs = now;
        try {
          const ori = await runDocOriInference(media);
          if (ori && ori.confidence >= 0.68) {
            if (lastDocOriCandidate === ori.fixDeg) {
              docOriStreak++;
            } else {
              lastDocOriCandidate = ori.fixDeg;
              docOriStreak = 1;
            }
            if (docOriStreak >= 2 && baseAngleDeg !== ori.fixDeg) {
              baseAngleDeg = ori.fixDeg;
              kalmanAngle = 0;
              fineAngleDeg = 0;
              applyTransform();
            }
          }
        } catch (e) {
          setStatus('DocOri ошибка: ' + (e.message || 'сеть'));
        } finally {
          aiBusy = false;
        }
      }
      return;
    }

    if (horizonMode === 'geocalib') {
      const now = Date.now();
      if (!aiBusy && (now - lastAiRunTs) > 250) {
        aiBusy = true;
        lastAiRunTs = now;
        try {
          const geo = await runGeoCalibInference(media);
          if (geo) updateKalman(geo.angleDeg, geo.confidence);
        } catch (e) {
          setStatus('GeoCalib ошибка: ' + (e.message || 'сеть'));
        } finally {
          aiBusy = false;
        }
      }
    }
  }

  function startLoop() {
    if (fastLoopTimer) clearInterval(fastLoopTimer);
    fastLoopTimer = setInterval(tickHorizon, 90);
  }

  function stopLoop() {
    if (fastLoopTimer) {
      clearInterval(fastLoopTimer);
      fastLoopTimer = null;
    }
  }

  // =========================================================================
  // 6. UI Controls & Zoom / Pan
  // =========================================================================
  if (btnRotLeft) {
    btnRotLeft.addEventListener('click', () => {
      baseAngleDeg = (baseAngleDeg - 90 + 360) % 360;
      if (horizonMode === 'geocalib') {
        kalmanAngle = normAngle180(kalmanAngle - 90);
        fineAngleDeg = kalmanAngle;
      }
      applyTransform();
    });
  }

  if (btnRotRight) {
    btnRotRight.addEventListener('click', () => {
      baseAngleDeg = (baseAngleDeg + 90) % 360;
      if (horizonMode === 'geocalib') {
        kalmanAngle = normAngle180(kalmanAngle + 90);
        fineAngleDeg = kalmanAngle;
      }
      applyTransform();
    });
  }

  if (btnRotReset) {
    btnRotReset.addEventListener('click', () => {
      baseAngleDeg = 0;
      fineAngleDeg = 0;
      kalmanAngle = 0;
      displayAngleDeg = 0;
      zoomScale = 1.0;
      panX = 0;
      panY = 0;
      applyTransform();
    });
  }

  if (btnHorizonLock) {
    btnHorizonLock.addEventListener('click', () => {
      angleLocked = !angleLocked;
      btnHorizonLock.classList.toggle('btn-primary', angleLocked);
      btnHorizonLock.classList.toggle('btn-secondary', !angleLocked);
      btnHorizonLock.textContent = angleLocked ? '🔒 Зафикс.' : '🔓 Фикс';
    });
  }

  if (horizonModeSelect) {
    horizonModeSelect.addEventListener('change', () => {
      horizonMode = horizonModeSelect.value;
      angleLocked = false;
      if (btnHorizonLock) {
        btnHorizonLock.classList.remove('btn-primary');
        btnHorizonLock.classList.add('btn-secondary');
        btnHorizonLock.textContent = '🔓 Фикс';
      }
      if (horizonMode === 'off') {
        stopLoop();
        fineAngleDeg = 0;
        kalmanAngle = 0;
        setStatus('');
        applyTransform();
      } else {
        if (horizonMode === 'fast') setStatus('Собель + Калман');
        else if (horizonMode === 'docori') setStatus('DocOri AI...');
        else if (horizonMode === 'geocalib') setStatus('GeoCalib AI...');
        startLoop();
      }
    });
  }

  if (btnSharpen) {
    btnSharpen.addEventListener('click', () => {
      sharpenEnabled = !sharpenEnabled;
      btnSharpen.classList.toggle('btn-primary', sharpenEnabled);
      btnSharpen.classList.toggle('btn-secondary', !sharpenEnabled);
      applyTransform();
    });
  }

  if (btnZoomReset) {
    btnZoomReset.addEventListener('click', () => {
      zoomScale = 1.0;
      panX = 0;
      panY = 0;
      applyTransform();
    });
  }

  if (videoArea) {
    videoArea.addEventListener('wheel', (e) => {
      if (!getActiveMediaEl()) return;
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.15 : (1 / 1.15);
      zoomScale = Math.max(1.0, Math.min(4.5, zoomScale * factor));
      if (zoomScale <= 1.01) {
        zoomScale = 1.0;
        panX = 0;
        panY = 0;
      }
      applyTransform();
    }, { passive: false });

    videoArea.addEventListener('mousedown', (e) => {
      if (e.target.closest('.video-controls-bar') || zoomScale <= 1.01) return;
      isDragging = true;
      dragStartX = e.clientX - panX;
      dragStartY = e.clientY - panY;
      videoArea.style.cursor = 'grabbing';
    });

    window.addEventListener('mousemove', (e) => {
      if (!isDragging) return;
      panX = e.clientX - dragStartX;
      panY = e.clientY - dragStartY;
      applyTransform();
    });

    window.addEventListener('mouseup', () => {
      if (!isDragging) return;
      isDragging = false;
      if (videoArea) videoArea.style.cursor = '';
    });

    videoArea.addEventListener('dblclick', (e) => {
      if (e.target.closest('.video-controls-bar')) return;
      zoomScale = 1.0;
      panX = 0;
      panY = 0;
      applyTransform();
    });
  }

  window.addEventListener('resize', applyTransform);
  if (remoteVideo) remoteVideo.addEventListener('loadedmetadata', applyTransform);
  if (fallbackImage) fallbackImage.addEventListener('load', applyTransform);

  window.MentorHorizon = {
    refresh: applyTransform
  };
})();

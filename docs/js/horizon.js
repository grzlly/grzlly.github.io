/**
 * MentorLink — 2026 Hybrid 360° Auto-Horizon + Zoom/Pan
 * - Phone camera: real hardware gravity sensor over WebRTC DataChannel (0.6° precision, 0% CPU, 360°)
 * - USB OTG camera (no sensor):
 *     1) Smart Text/Screen ROI Sobel (instant leveling, ignores dark desk clutter)
 *     2) Multi-Crop DocOri (Full + High-Text ROI) with 4-class Temporal EMA Voting (true 360° text orientation)
 *     3) GeoCalib (ECCV 2024) operating inside baseAngleDeg ±45° sweet spot with:
 *        - 4-angle startup disambiguation (handles 180° upside-down scenes even with zero text)
 *        - seamless ±48° -> ±90° quadrant handoff (continuous 360° tracking with zero ±90° wall!)
 */
(function () {
  'use strict';

  const ORT_CDN = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort.all.min.js';
  const ORT_WASM_BASE = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/';
  const DOC_ORI_URL = 'https://huggingface.co/marsena/paddleocr-onnx-models/resolve/main/PP-LCNet_x1_0_doc_ori_infer.onnx';
  const GEOCALIB_URL = 'https://huggingface.co/mprib/geocalib-fields-onnx/resolve/d6679bcfd0037829c6d8543a90efc54fd7c934d3/geocalib_fields.onnx';
  const MODEL_CACHE_NAME = 'mentorlink-ai-models-v1';

  const videoArea = document.getElementById('camVideoArea');
  const remoteVideo = document.getElementById('camRemoteVideo');
  const fallbackImage = document.getElementById('camFallbackImage');
  const enhanceCanvas = document.getElementById('camEnhanceCanvas');

  const btnRotLeft = document.getElementById('btnRotLeft');
  const btnRotRight = document.getElementById('btnRotRight');
  const btnRotReset = document.getElementById('btnRotReset');
  const btnHorizonLock = document.getElementById('btnHorizonLock');
  const horizonModeSelect = document.getElementById('horizonModeSelect');
  const horizonAngleBadge = document.getElementById('horizonAngleBadge');
  const horizonStatusText = document.getElementById('horizonStatusText');
  const btnSharpen = document.getElementById('btnSharpen');
  const btnZoomReset = document.getElementById('btnZoomReset');

  let baseAngleDeg = 0;
  let fineAngleDeg = 0;
  let displayAngleDeg = 0;
  let horizonMode = horizonModeSelect ? horizonModeSelect.value : 'auto';
  let angleLocked = false;
  let sharpenEnabled = false;

  // Phone hardware gravity sensor state
  let sensorActiveTs = 0;
  let sensorSrc = '';
  let sensorFlat = false;
  let sensorSmoothDeg = null;

  // Zoom / Pan state
  let zoomScale = 1.0;
  let panX = 0;
  let panY = 0;
  let isDragging = false;
  let dragStartX = 0;
  let dragStartY = 0;

  // Kalman smoother for fine tilt
  let kalmanAngle = 0;
  let kalmanP = 10.0;
  const KALMAN_Q = 0.65;
  const KALMAN_R = 4.2;
  const DEADBAND_DEG = 1.0;

  // ONNX sessions & visual 360° state
  let ortLoaded = false;
  let docOriSession = null;
  let geoCalibSession = null;
  let geoCalibLoading = false;
  let geoCalibFailed = false;
  let geoCalibProbed360 = false;
  let aiBusy = false;
  let lastDocOriTs = 0;
  let lastGeoTs = 0;
  let docEma = [0.25, 0.25, 0.25, 0.25];
  let docLockedStrong = false;

  const gradCanvas = document.createElement('canvas');
  const gradCtx = gradCanvas.getContext('2d', { willReadFrequently: true });
  const aiCanvas = document.createElement('canvas');
  const aiCtx = aiCanvas.getContext('2d', { willReadFrequently: true });
  const roiCanvas = document.createElement('canvas');
  roiCanvas.width = 96;
  roiCanvas.height = 96;
  const roiCtx = roiCanvas.getContext('2d', { willReadFrequently: true });

  let fastLoopTimer = null;

  function setStatus(msg) {
    if (horizonStatusText) horizonStatusText.textContent = msg;
  }

  function normAngle180(deg) {
    return ((deg + 180) % 360 + 360) % 360 - 180;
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
    const targetDeg = baseAngleDeg + fineAngleDeg;

    const delta = normAngle180(targetDeg - displayAngleDeg);
    displayAngleDeg += delta;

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

    [remoteVideo, fallbackImage, enhanceCanvas].forEach(el => {
      if (!el) return;
      el.style.transform = transformStr;
      if (el !== enhanceCanvas) {
        el.style.filter = filterStr;
      }
    });

    if (horizonAngleBadge) {
      const shown = normAngle180(displayAngleDeg);
      horizonAngleBadge.textContent = `${shown >= 0 ? '+' : ''}${shown.toFixed(1)}°`;
    }
    if (btnZoomReset) {
      btnZoomReset.textContent = `🔍 ${zoomScale.toFixed(1)}×`;
    }
  }

  function updateKalman(measuredDeg, confidence, allowQuadrantHandoff) {
    const err = normAngle180(measuredDeg - kalmanAngle);
    if (Math.abs(err) < DEADBAND_DEG) return;
    const confScale = Math.max(0.25, Math.min(1.0, confidence || 0.7));
    const R = KALMAN_R / confScale;
    kalmanP += KALMAN_Q;
    const K = kalmanP / (kalmanP + R);
    kalmanAngle = normAngle180(kalmanAngle + K * err);
    kalmanP = (1 - K) * kalmanP;

    // Seamless 360° quadrant handoff: keeps GeoCalib permanently inside its +-45° sweet spot!
    if (allowQuadrantHandoff) {
      if (kalmanAngle > 48) {
        baseAngleDeg = (baseAngleDeg + 90) % 360;
        kalmanAngle -= 90;
        docEma = [docEma[3], docEma[0], docEma[1], docEma[2]];
      } else if (kalmanAngle < -48) {
        baseAngleDeg = (baseAngleDeg + 270) % 360;
        kalmanAngle += 90;
        docEma = [docEma[1], docEma[2], docEma[3], docEma[0]];
      }
    }

    fineAngleDeg = kalmanAngle;
    applyTransform();
  }

  // Sobel edge-angle estimator weighted toward bright/high-contrast screen/paper pixels
  function estimateFineTiltSobel(media) {
    const isQuarter = (Math.abs(baseAngleDeg % 180) === 90);
    const effW = isQuarter ? media.h : media.w;
    const effH = isQuarter ? media.w : media.h;
    const tw = 240;
    const th = Math.max(96, Math.round((tw * effH) / effW));
    if (gradCanvas.width !== tw || gradCanvas.height !== th) {
      gradCanvas.width = tw;
      gradCanvas.height = th;
    }

    gradCtx.save();
    gradCtx.clearRect(0, 0, tw, th);
    if (baseAngleDeg % 360 !== 0) {
      gradCtx.translate(tw / 2, th / 2);
      gradCtx.rotate((baseAngleDeg * Math.PI) / 180);
      if (isQuarter) {
        gradCtx.drawImage(media.el, -th / 2, -tw / 2, th, tw);
      } else {
        gradCtx.drawImage(media.el, -tw / 2, -th / 2, tw, th);
      }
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
        // Favor brighter screen/paper edges over dark desk clutter
        const brightBoost = 0.35 + (gray[idx] / 255) * 0.9;
        const w = mag * mag * brightBoost;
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

  function loadOrtScript() {
    if (ortLoaded && window.ort) return Promise.resolve(window.ort);
    if (window.ort) {
      window.ort.env.wasm.wasmPaths = ORT_WASM_BASE;
      window.ort.env.wasm.numThreads = 1;
      ortLoaded = true;
      return Promise.resolve(window.ort);
    }
    return new Promise((resolve, reject) => {
      const existing = document.querySelector('script[data-mentor-ort="1"]');
      if (existing) {
        existing.addEventListener('load', () => { ortLoaded = true; resolve(window.ort); });
        existing.addEventListener('error', () => reject(new Error('Не удалось загрузить onnxruntime-web')));
        return;
      }
      const s = document.createElement('script');
      s.src = ORT_CDN;
      s.dataset.mentorOrt = '1';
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

  window.MentorLoadOrt = loadOrtScript;

  let ortQueue = Promise.resolve();
  window.MentorOrtRun = function (fn) {
    const next = ortQueue.then(fn, fn);
    ortQueue = next.then(() => {}, () => {});
    return next;
  };

  async function fetchModelBuffer(url, label) {
    try {
      if ('caches' in window) {
        const cache = await caches.open(MODEL_CACHE_NAME);
        const cached = await cache.match(url);
        if (cached) {
          setStatus(`${label}: кэш`);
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

  async function createOrtSession(url, label, wasmOnly) {
    const ort = await loadOrtScript();
    const buffer = await fetchModelBuffer(url, label);
    setStatus(`${label}: запуск ${wasmOnly ? 'WASM' : 'GPU/WASM'}...`);
    return await window.MentorOrtRun(async () => {
      if (!wasmOnly && ('gpu' in navigator)) {
        try {
          const sess = await ort.InferenceSession.create(buffer, { executionProviders: ['webgpu', 'wasm'] });
          setStatus(`${label}: готов (GPU)`);
          return sess;
        } catch (e) {}
      }
      const sess = await ort.InferenceSession.create(buffer, { executionProviders: ['wasm'] });
      setStatus(`${label}: готов (WASM)`);
      return sess;
    });
  }

  async function ensureGeoCalibSession() {
    if (geoCalibSession) return geoCalibSession;
    if (geoCalibLoading || geoCalibFailed) return null;
    geoCalibLoading = true;
    try {
      geoCalibSession = await createOrtSession(GEOCALIB_URL, 'GeoCalib 113МБ', false);
      return geoCalibSession;
    } catch (e) {
      geoCalibFailed = true;
      setStatus('GeoCalib недоступен, работаю через DocOri');
      return null;
    } finally {
      geoCalibLoading = false;
    }
  }

  // Draw media pre-rotated by preRotDeg into a square canvas of size sz, with optional normalized sub-crop (cx, cy, zoom)
  function drawPreRotatedSquare(ctx, media, sz, preRotDeg, cxNorm, cyNorm, cropZoom) {
    const baseScale = sz / Math.min(media.w, media.h);
    const scale = baseScale * (cropZoom || 1.0);
    const dw = media.w * scale;
    const dh = media.h * scale;
    const ox = (0.5 - (cxNorm === undefined ? 0.5 : cxNorm)) * sz * (cropZoom || 1.0);
    const oy = (0.5 - (cyNorm === undefined ? 0.5 : cyNorm)) * sz * (cropZoom || 1.0);

    ctx.save();
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, sz, sz);
    ctx.translate(sz / 2 + ox, sz / 2 + oy);
    if (Math.abs(preRotDeg) > 0.5) {
      ctx.rotate((preRotDeg * Math.PI) / 180);
    }
    ctx.drawImage(media.el, -dw / 2, -dh / 2, dw, dh);
    ctx.restore();
  }

  // Locate the brightest, highest-text-density 50% ROI inside the pre-rotated square
  function findBestTextRoiCenter(media, preRotDeg) {
    const sz = 96;
    drawPreRotatedSquare(roiCtx, media, sz, preRotDeg, 0.5, 0.5, 1.0);
    const d = roiCtx.getImageData(0, 0, sz, sz).data;
    const lum = new Float32Array(sz * sz);
    for (let i = 0, p = 0; i < lum.length; i++, p += 4) {
      lum[i] = 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2];
    }

    const G = 6;
    const cell = sz / G;
    const gridScore = new Float32Array(G * G);
    for (let gy = 0; gy < G; gy++) {
      for (let gx = 0; gx < G; gx++) {
        let eSum = 0;
        let bSum = 0;
        let cnt = 0;
        const x0 = Math.max(1, gx * cell);
        const y0 = Math.max(1, gy * cell);
        const x1 = Math.min(sz - 2, (gx + 1) * cell);
        const y1 = Math.min(sz - 2, (gy + 1) * cell);
        for (let y = y0; y < y1; y++) {
          const row = y * sz;
          for (let x = x0; x < x1; x++) {
            const idx = row + x;
            const e = Math.abs(lum[idx + 1] - lum[idx - 1]) + Math.abs(lum[idx + sz] - lum[idx - sz]);
            if (e > 18) eSum += e;
            bSum += lum[idx];
            cnt++;
          }
        }
        gridScore[gy * G + gx] = (cnt > 0) ? (eSum / cnt) * (0.35 + (bSum / cnt) / 180) : 0;
      }
    }

    // Best 3x3 block center
    let bestVal = -1;
    let bestCx = 0.5;
    let bestCy = 0.5;
    for (let by = 0; by <= G - 3; by++) {
      for (let bx = 0; bx <= G - 3; bx++) {
        let s = 0;
        for (let dy = 0; dy < 3; dy++) {
          for (let dx = 0; dx < 3; dx++) {
            s += gridScore[(by + dy) * G + (bx + dx)];
          }
        }
        if (s > bestVal) {
          bestVal = s;
          bestCx = (bx + 1.5) / G;
          bestCy = (by + 1.5) / G;
        }
      }
    }
    return { cx: bestCx, cy: bestCy };
  }

  async function runDocOriSingleCrop(media, preRotDeg, cxNorm, cyNorm, cropZoom) {
    const sz = 224;
    aiCanvas.width = sz;
    aiCanvas.height = sz;
    drawPreRotatedSquare(aiCtx, media, sz, preRotDeg, cxNorm, cyNorm, cropZoom);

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

    const logits = await window.MentorOrtRun(async () => {
      if (!docOriSession) throw new Error('session reset');
      const inputName = docOriSession.inputNames[0];
      const tensor = new window.ort.Tensor('float32', input, [1, 3, sz, sz]);
      try {
        const out = await docOriSession.run({ [inputName]: tensor });
        const outTensor = out[docOriSession.outputNames[0]];
        const arr = [outTensor.data[0], outTensor.data[1], outTensor.data[2], outTensor.data[3]];
        if (outTensor && typeof outTensor.dispose === 'function') outTensor.dispose();
        return arr;
      } finally {
        if (tensor && typeof tensor.dispose === 'function') tensor.dispose();
      }
    });

    let maxLogit = -Infinity;
    for (let i = 0; i < 4; i++) if (logits[i] > maxLogit) maxLogit = logits[i];
    const exps = [0, 1, 2, 3].map(i => Math.exp(logits[i] - maxLogit));
    const sumExp = exps.reduce((a, b) => a + b, 0);
    return exps.map(v => v / sumExp);
  }

  // Multi-crop DocOri (Full + Text/Screen ROI) with 4-class Temporal EMA Voting
  async function runDocOriMultiCrop(media) {
    if (!docOriSession) {
      docOriSession = await createOrtSession(DOC_ORI_URL, 'DocOri 6.5МБ', true);
    }
    const preRotDeg = fineAngleDeg;
    const pFull = await runDocOriSingleCrop(media, preRotDeg, 0.5, 0.5, 1.0);
    const roi = findBestTextRoiCenter(media, preRotDeg);
    const pRoi = await runDocOriSingleCrop(media, preRotDeg, roi.cx, roi.cy, 1.75);

    const blended = [0, 1, 2, 3].map(i => pFull[i] * 0.40 + pRoi[i] * 0.60);
    for (let i = 0; i < 4; i++) {
      docEma[i] = docEma[i] * 0.58 + blended[i] * 0.42;
    }

    let bestIdx = 0;
    let bestProb = 0;
    let secondProb = 0;
    for (let i = 0; i < 4; i++) {
      const pr = docEma[i];
      if (pr > bestProb) {
        secondProb = bestProb;
        bestProb = pr;
        bestIdx = i;
      } else if (pr > secondProb) {
        secondProb = pr;
      }
    }
    // PaddleOCR labels [0, 90, 180, 270] are CCW angles -> rotating CW by the same angle restores upright
    const fixDeg = [0, 90, 180, 270][bestIdx];
    return { fixDeg, confidence: bestProb, margin: bestProb - secondProb };
  }

  // Run GeoCalib on media pre-rotated by baseDeg (0/90/180/270) so it always works inside +-45° sweet spot!
  async function runGeoCalibInference(media, baseDeg) {
    const sess = await ensureGeoCalibSession();
    if (!sess) return null;

    const rotDeg = ((baseDeg % 360) + 360) % 360;
    const isQuarter = (rotDeg === 90 || rotDeg === 270);
    const effW = isQuarter ? media.h : media.w;
    const effH = isQuarter ? media.w : media.h;
    const aspect = effW / effH;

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
    aiCtx.save();
    aiCtx.clearRect(0, 0, tw, th);
    if (rotDeg !== 0) {
      aiCtx.translate(tw / 2, th / 2);
      aiCtx.rotate((rotDeg * Math.PI) / 180);
      if (isQuarter) {
        aiCtx.drawImage(media.el, -th / 2, -tw / 2, th, tw);
      } else {
        aiCtx.drawImage(media.el, -tw / 2, -th / 2, tw, th);
      }
    } else {
      aiCtx.drawImage(media.el, 0, 0, tw, th);
    }
    aiCtx.restore();

    const data = aiCtx.getImageData(0, 0, tw, th).data;
    const plane = tw * th;
    const input = new Float32Array(3 * plane);
    for (let i = 0, p = 0; i < plane; i++, p += 4) {
      input[i] = data[p] / 255;
      input[plane + i] = data[p + 1] / 255;
      input[2 * plane + i] = data[p + 2] / 255;
    }

    const { upField, upConf } = await window.MentorOrtRun(async () => {
      const tensor = new window.ort.Tensor('float32', input, [1, 3, th, tw]);
      try {
        const out = await sess.run({ image: tensor });
        const uf = new Float32Array(out.up_field.data);
        const uc = new Float32Array(out.up_confidence.data);
        if (out.up_field && typeof out.up_field.dispose === 'function') out.up_field.dispose();
        if (out.up_confidence && typeof out.up_confidence.dispose === 'function') out.up_confidence.dispose();
        return { upField: uf, upConf: uc };
      } finally {
        if (tensor && typeof tensor.dispose === 'function') tensor.dispose();
      }
    });

    let sumX = 0;
    let sumY = 0;
    let sumW = 0;
    let uprightSum = 0;
    for (let i = 0; i < plane; i++) {
      const w = Math.max(0.01, upConf[i]);
      const ux = upField[i];
      const uy = upField[plane + i];
      sumX += ux * w;
      sumY += uy * w;
      sumW += w;
      if (uy < 0) uprightSum += (-uy) * w;
    }
    if (sumW <= 0) return null;
    const ux = sumX / sumW;
    const uy = sumY / sumW;
    const mag = Math.hypot(ux, uy);
    if (mag < 0.14) return null;

    const cssAngleDeg = (Math.atan2(-ux, -uy) * 180) / Math.PI;
    const uprightScore = (uprightSum / plane) * Math.max(0, -uy);
    return {
      angleDeg: cssAngleDeg,
      confidence: Math.min(1.0, mag),
      uprightScore: uprightScore
    };
  }

  // 1-time 4-quadrant GeoCalib disambiguation when starting upside-down/sideways with zero text
  async function probeGeoCalib360Initial(media) {
    const candidates = [0, 90, 180, 270];
    let bestDeg = baseAngleDeg;
    let bestScore = -1;
    let bestAngle = 0;
    for (const deg of candidates) {
      const res = await runGeoCalibInference(media, deg);
      if (res && res.uprightScore > bestScore) {
        bestScore = res.uprightScore;
        bestDeg = deg;
        bestAngle = res.angleDeg;
      }
    }
    geoCalibProbed360 = true;
    if (bestScore > 0.08 && !docLockedStrong) {
      baseAngleDeg = bestDeg;
      kalmanAngle = normAngle180(bestAngle);
      fineAngleDeg = kalmanAngle;
      applyTransform();
    }
  }

  function isPhoneSensorActive() {
    return sensorSrc === 'phone' && !sensorFlat && (Date.now() - sensorActiveTs) < 4000;
  }

  function onSensorTelemetry(data) {
    if (!data || typeof data.deg !== 'number' || !Number.isFinite(data.deg)) return;
    sensorActiveTs = Date.now();
    sensorSrc = String(data.src || 'phone');
    sensorFlat = Boolean(data.flat);

    if (horizonMode !== 'auto' || angleLocked) return;
    if (sensorSrc !== 'phone' || sensorFlat) return;

    const target = normAngle180(data.deg);
    if (sensorSmoothDeg === null) {
      sensorSmoothDeg = target;
    } else {
      const err = normAngle180(target - sensorSmoothDeg);
      if (Math.abs(err) >= 0.6) {
        sensorSmoothDeg = normAngle180(sensorSmoothDeg + err * 0.45);
      }
    }
    kalmanAngle = sensorSmoothDeg;
    fineAngleDeg = sensorSmoothDeg;
    setStatus('📱 Датчик');
    applyTransform();
  }

  async function tickHorizon() {
    if (horizonMode === 'off' || angleLocked) return;
    const media = getActiveMediaEl();
    if (!media) return;

    // 1) Phone camera -> hardware gravity sensor (instant 360°, 0% CPU)
    if (horizonMode === 'auto' && isPhoneSensorActive()) {
      return;
    }

    // 2) Fast Sobel-only mode
    if (horizonMode === 'fast') {
      const res = estimateFineTiltSobel(media);
      if (res) updateKalman(res.angleDeg, res.confidence, false);
      return;
    }

    const useGeoHybrid = (horizonMode === 'geocalib' || horizonMode === 'auto');
    const now = Date.now();

    // While GeoCalib is not yet loaded (or in pure docori mode), keep fine tilt smooth with bright-weighted Sobel
    if (!geoCalibSession || horizonMode === 'docori') {
      const fine = estimateFineTiltSobel(media);
      if (fine) updateKalman(fine.angleDeg, fine.confidence, false);
    }

    // Kick off GeoCalib background load in hybrid/geocalib mode (only when NOT using phone sensor!)
    if (useGeoHybrid && !geoCalibSession && !geoCalibLoading && !geoCalibFailed) {
      // Wait 1.8s in 'auto' mode so phone sensor telemetry arrives first before downloading GeoCalib for USB camera
      if (horizonMode === 'geocalib' || sensorSrc === 'usb' || sensorFlat || (now - lastDocOriTs > 0 && sensorActiveTs === 0)) {
        ensureGeoCalibSession();
      }
    }

    if (aiBusy) return;

    // 3) DocOri Multi-Crop (Full + Text ROI) + Temporal EMA -> true 360° quadrant lock
    if ((now - lastDocOriTs) > 1300) {
      aiBusy = true;
      lastDocOriTs = now;
      try {
        const ori = await runDocOriMultiCrop(media);
        if (ori) {
          const shownFix = normAngle180(ori.fixDeg);
          const pct = Math.round(ori.confidence * 100);
          const strong = (ori.confidence >= 0.56) || (ori.confidence >= 0.40 && ori.margin >= 0.11);
          if (strong) {
            docLockedStrong = true;
            if (baseAngleDeg !== ori.fixDeg) {
              baseAngleDeg = ori.fixDeg;
              applyTransform();
            }
            setStatus(geoCalibSession && useGeoHybrid
              ? `🤖 360° AI (${shownFix >= 0 ? '+' : ''}${shownFix}° · ${pct}%)`
              : `AI ${shownFix >= 0 ? '+' : ''}${shownFix}° (${pct}%)`);
          } else {
            setStatus(geoCalibSession && useGeoHybrid
              ? `🤖 GeoCalib 360°`
              : `AI ~${shownFix >= 0 ? '+' : ''}${shownFix}° (${pct}%)`);
          }
        }
      } catch (e) {
        docOriSession = null;
        setStatus('DocOri ошибка: ' + (e.message || 'сеть'));
      } finally {
        aiBusy = false;
      }
      return;
    }

    // 4) GeoCalib 360° continuous visual gravity roll (inside baseAngleDeg ±45° with seamless ±48°->±90° handoff)
    if (useGeoHybrid && geoCalibSession && (now - lastGeoTs) > 320) {
      aiBusy = true;
      lastGeoTs = now;
      try {
        if (!geoCalibProbed360 && !docLockedStrong) {
          await probeGeoCalib360Initial(media);
        } else {
          const geo = await runGeoCalibInference(media, baseAngleDeg);
          if (geo) {
            updateKalman(geo.angleDeg, geo.confidence, true);
          }
        }
      } catch (e) {
        geoCalibSession = null;
        setStatus('GeoCalib ошибка: ' + (e.message || 'сеть'));
      } finally {
        aiBusy = false;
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

  function getViewportState() {
    let focusNormX = 0.5;
    let focusNormY = 0.5;
    if (videoArea && zoomScale > 1.05) {
      const cw = videoArea.clientWidth || 1280;
      const ch = videoArea.clientHeight || 720;
      // Map screen-space pan back into pre-rotated video normalized coordinates
      const rad = (-displayAngleDeg * Math.PI) / 180;
      const dx = -panX / (cw * zoomScale);
      const dy = -panY / (ch * zoomScale);
      const rx = dx * Math.cos(rad) - dy * Math.sin(rad);
      const ry = dx * Math.sin(rad) + dy * Math.cos(rad);
      focusNormX = Math.max(0.05, Math.min(0.95, 0.5 + rx));
      focusNormY = Math.max(0.05, Math.min(0.95, 0.5 + ry));
    }
    return { zoomScale, panX, panY, displayAngleDeg, focusNormX, focusNormY };
  }

  if (btnRotLeft) {
    btnRotLeft.addEventListener('click', () => {
      baseAngleDeg = (baseAngleDeg - 90 + 360) % 360;
      applyTransform();
    });
  }

  if (btnRotRight) {
    btnRotRight.addEventListener('click', () => {
      baseAngleDeg = (baseAngleDeg + 90) % 360;
      applyTransform();
    });
  }

  if (btnRotReset) {
    btnRotReset.addEventListener('click', () => {
      baseAngleDeg = 0;
      fineAngleDeg = 0;
      kalmanAngle = 0;
      displayAngleDeg = 0;
      docEma = [0.25, 0.25, 0.25, 0.25];
      docLockedStrong = false;
      geoCalibProbed360 = false;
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
      docEma = [0.25, 0.25, 0.25, 0.25];
      docLockedStrong = false;
      geoCalibProbed360 = false;
      if (btnHorizonLock) {
        btnHorizonLock.classList.remove('btn-primary');
        btnHorizonLock.classList.add('btn-secondary');
        btnHorizonLock.textContent = '🔓 Фикс';
      }
      if (horizonMode === 'off') {
        stopLoop();
        fineAngleDeg = 0;
        kalmanAngle = 0;
        sensorSmoothDeg = null;
        setStatus('');
        applyTransform();
      } else {
        sensorSmoothDeg = null;
        if (horizonMode === 'auto') setStatus('Датчик + AI 360°...');
        else if (horizonMode === 'fast') setStatus('Собель + Калман');
        else if (horizonMode === 'docori') setStatus('DocOri ROI AI...');
        else if (horizonMode === 'geocalib') setStatus('GeoCalib 360° + Текст...');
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
      zoomScale = Math.max(1.0, Math.min(5.0, zoomScale * factor));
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

  if (horizonMode !== 'off') {
    if (horizonMode === 'auto') setStatus('Датчик + AI 360°...');
    else if (horizonMode === 'fast') setStatus('Собель + Калман');
    else if (horizonMode === 'docori') setStatus('DocOri ROI AI...');
    else if (horizonMode === 'geocalib') setStatus('GeoCalib 360° + Текст...');
    startLoop();
  }

  window.MentorHorizon = {
    refresh: applyTransform,
    onSensorTelemetry: onSensorTelemetry,
    getViewportState: getViewportState
  };
})();

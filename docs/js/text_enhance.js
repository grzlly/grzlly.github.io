/**
 * MentorLink — Clean GPU Text Clarity Engine (Zero-Artifact WebGL2 60fps + Optional Raw-Input Swin2SR x2)
 * - Default ('webgl'): delicate AMD FidelityFX CAS (0.50, adjustable) + gentle micro-noise denoise (no trails, no halos, no chroma smear)
 * - 'off': 100% raw native <video> (for NVIDIA RTX VSR / untouched stream)
 * - 'doc': clean high-contrast document mode for faded text on paper/screens
 * - 'ai': opt-in Swin2SR x2 fed strictly from RAW unsharpened video frames (100% native pixels, swaps only when complete & static)
 */
(function () {
  'use strict';

  const ORT_CDN = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort.all.min.js';
  const ORT_WASM_BASE = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/';
  const SWIN2SR_X2_URL = 'https://huggingface.co/Xenova/swin2SR-lightweight-x2-64/resolve/main/onnx/model.onnx';
  const MODEL_CACHE_NAME = 'mentorlink-ai-models-v1';

  const camVideoArea = document.getElementById('camVideoArea');
  const camRemoteVideo = document.getElementById('camRemoteVideo');
  const camFallbackImage = document.getElementById('camFallbackImage');
  const camEnhanceCanvas = document.getElementById('camEnhanceCanvas');
  const enhanceModeSelect = document.getElementById('enhanceModeSelect');
  const enhanceStatusText = document.getElementById('enhanceStatusText');

  if (!camEnhanceCanvas) return;

  let enhanceMode = enhanceModeSelect ? enhanceModeSelect.value : 'webgl';

  const dispCtx = camEnhanceCanvas.getContext('2d', { alpha: false });

  const glCanvas = document.createElement('canvas');
  const gl = glCanvas.getContext('webgl2', {
    alpha: false,
    antialias: false,
    preserveDrawingBuffer: true,
    powerPreference: 'high-performance'
  });

  const probeCanvas = document.createElement('canvas');
  probeCanvas.width = 64;
  probeCanvas.height = 36;
  const probeCtx = probeCanvas.getContext('2d', { willReadFrequently: true });
  let prevProbeGray = null;
  let lastProbeTs = 0;
  let sceneStillSinceTs = 0;
  let sceneMotionScore = 1.0;

  let autoBlack = 0.0;
  let autoWhite = 1.0;

  // Optional Swin2SR x2 session (strictly opt-in, fed from RAW video, never pre-sharpened)
  let swinSession = null;
  let swinProvider = '';
  let swinLoading = false;
  let swinFailed = false;

  let aiWorking = false;
  let aiResultCanvas = document.createElement('canvas');
  let aiResultCtx = aiResultCanvas.getContext('2d', { alpha: false });
  let aiWorkCanvas = document.createElement('canvas');
  let aiWorkCtx = aiWorkCanvas.getContext('2d', { alpha: false });
  let aiResultValid = false;
  let aiResultSrcW = 0;
  let aiResultSrcH = 0;
  let aiGenerationId = 0;
  let lastAiCompletedTs = 0;

  const tileCanvas = document.createElement('canvas');
  const tileCtx = tileCanvas.getContext('2d', { willReadFrequently: true });
  const scoreCanvas = document.createElement('canvas');
  scoreCanvas.width = 96;
  scoreCanvas.height = 54;
  const scoreCtx = scoreCanvas.getContext('2d', { willReadFrequently: true });

  let glReady = false;
  let progDenoise = null;
  let progCas = null;
  let texSource = null;
  let texPing = [null, null];
  let fboPing = [null, null];
  let pingIdx = 0;
  let glWidth = 0;
  let glHeight = 0;
  let hasPrevFrame = false;

  let rafId = null;
  let videoFrameSeq = 0;
  let rvfcActive = false;
  let lastRenderedSeq = -1;
  let lastRenderedVideoTime = -1;
  let lastRenderedFallbackSrc = '';
  let lastRenderedMode = '';
  let aiDirty = false;
  let customCasSharpness = null;

  function attachVideoFrameObserver() {
    if (!camRemoteVideo || typeof camRemoteVideo.requestVideoFrameCallback !== 'function') return;
    if (rvfcActive) return;
    rvfcActive = true;
    const onVideoFrame = () => {
      videoFrameSeq++;
      if (camRemoteVideo) {
        camRemoteVideo.requestVideoFrameCallback(onVideoFrame);
      }
    };
    camRemoteVideo.requestVideoFrameCallback(onVideoFrame);
  }
  attachVideoFrameObserver();

  function setStatus(msg) {
    if (enhanceStatusText) enhanceStatusText.textContent = msg;
  }

  function loadOrt() {
    if (window.MentorLoadOrt) return window.MentorLoadOrt();
    if (window.ort) return Promise.resolve(window.ort);
    return new Promise((resolve, reject) => {
      const existing = document.querySelector('script[data-mentor-ort="1"]');
      if (existing) {
        existing.addEventListener('load', () => resolve(window.ort));
        existing.addEventListener('error', () => reject(new Error('ORT load error')));
        return;
      }
      const s = document.createElement('script');
      s.src = ORT_CDN;
      s.dataset.mentorOrt = '1';
      s.onload = () => {
        if (window.ort) {
          window.ort.env.wasm.wasmPaths = ORT_WASM_BASE;
          window.ort.env.wasm.numThreads = 1;
          resolve(window.ort);
        } else {
          reject(new Error('window.ort missing'));
        }
      };
      s.onerror = () => reject(new Error('Не удалось загрузить onnxruntime-web'));
      document.head.appendChild(s);
    });
  }

  async function fetchCachedModel(url, label) {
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
        setStatus(`${label}: ${Math.round((received / total) * 100)}%`);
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

  function runOrtSerialized(fn) {
    return window.MentorOrtRun ? window.MentorOrtRun(fn) : fn();
  }

  async function ensureSwinSession() {
    if (swinSession) return swinSession;
    if (swinLoading || swinFailed) return null;
    swinLoading = true;
    try {
      const ort = await loadOrt();
      const buf = await fetchCachedModel(SWIN2SR_X2_URL, 'Swin2SR ×2');
      setStatus('Swin2SR: запуск GPU...');
      if ('gpu' in navigator) {
        try {
          swinSession = await runOrtSerialized(() => ort.InferenceSession.create(buf, {
            executionProviders: ['webgpu', 'wasm']
          }));
          swinProvider = 'WebGPU';
          setStatus('AI ×2 готов (WebGPU)');
          return swinSession;
        } catch (gpuErr) {
          console.warn('[TextEnhance] WebGPU fallback to WASM:', gpuErr);
        }
      }
      swinSession = await runOrtSerialized(() => ort.InferenceSession.create(buf, { executionProviders: ['wasm'] }));
      swinProvider = 'CPU';
      setStatus('AI ×2 готов (CPU)');
      return swinSession;
    } catch (err) {
      console.error('[TextEnhance] Swin2SR load failed:', err);
      swinFailed = true;
      setStatus('WebGL2 60fps');
      return null;
    } finally {
      swinLoading = false;
    }
  }

  const VS_QUAD = `#version 300 es
    precision highp float;
    const vec2 POS[4] = vec2[4](
      vec2(-1.0, -1.0), vec2(1.0, -1.0),
      vec2(-1.0,  1.0), vec2(1.0,  1.0)
    );
    out vec2 vUv;
    void main() {
      vec2 p = POS[gl_VertexID];
      vUv = vec2(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5);
      gl_Position = vec4(p, 0.0, 1.0);
    }
  `;

  // Pass 1: Light zero-trail temporal micro-denoise (preserves full color & ClearType subpixels!)
  const FS_DENOISE = `#version 300 es
    precision highp float;
    in vec2 vUv;
    uniform sampler2D uCurr;
    uniform sampler2D uPrev;
    uniform float uHasPrev;
    out vec4 outColor;

    void main() {
      vec2 uvFlip = vec2(vUv.x, 1.0 - vUv.y);
      vec3 c = texture(uCurr, vUv).rgb;
      if (uHasPrev < 0.5) {
        outColor = vec4(c, 1.0);
        return;
      }
      vec3 p = texture(uPrev, uvFlip).rgb;
      float diff = length(c - p);
      // Only gently smooth tiny static CMOS speckle (< 0.04); zero trails on any motion
      float alpha = mix(0.62, 1.0, smoothstep(0.012, 0.045, diff));
      outColor = vec4(mix(p, c, alpha), 1.0);
    }
  `;

  // Pass 2: Delicate Halo-Free AMD FidelityFX CAS + Safe Levels (zero Retinex glow, zero letter distortion)
  const FS_CAS = `#version 300 es
    precision highp float;
    in vec2 vUv;
    uniform sampler2D uTex;
    uniform vec2 uTexel;
    uniform float uBlack;
    uniform float uWhite;
    uniform float uSharpness;
    uniform float uDocMode;
    out vec4 outColor;

    vec3 applyTone(vec3 rgb) {
      float span = max(0.70, uWhite - uBlack);
      vec3 c = clamp((rgb - vec3(uBlack)) / span, 0.0, 1.0);
      if (uDocMode > 0.5) {
        float y = dot(c, vec3(0.299, 0.587, 0.114));
        // Clean S-curve contrast for faded document/screen text without spatial halos
        float sc = clamp((y - 0.5) * 1.45 + 0.5, 0.0, 1.0);
        c = mix(c, vec3(sc), 0.78);
      }
      return c;
    }

    void main() {
      vec2 uv = vec2(vUv.x, 1.0 - vUv.y);
      vec3 e = applyTone(texture(uTex, uv).rgb);
      vec3 b = applyTone(texture(uTex, uv + vec2( 0.0, -uTexel.y)).rgb);
      vec3 d = applyTone(texture(uTex, uv + vec2(-uTexel.x,  0.0)).rgb);
      vec3 f = applyTone(texture(uTex, uv + vec2( uTexel.x,  0.0)).rgb);
      vec3 h = applyTone(texture(uTex, uv + vec2( 0.0,  uTexel.y)).rgb);

      // AMD FidelityFX CAS — strictly bounded by local [min, max] so it CANNOT create halos or fake strokes
      vec3 mn = min(min(min(d, e), min(f, b)), h);
      vec3 mx = max(max(max(d, e), max(f, b)), h);

      vec3 rcpM = 1.0 / max(mx, vec3(0.0001));
      vec3 amp = clamp(min(mn, 1.0 - mx) * rcpM, 0.0, 1.0);
      amp = sqrt(amp);

      float peak = -1.0 / mix(8.0, 5.0, uSharpness);
      vec3 w = amp * peak;
      vec3 rcpW = 1.0 / (1.0 + 4.0 * w);

      vec3 sharpened = clamp(((b + d + f + h) * w + e) * rcpW, 0.0, 1.0);
      outColor = vec4(sharpened, 1.0);
    }
  `;

  function compileShader(type, src) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      console.error('[TextEnhance] Shader error:', gl.getShaderInfoLog(sh));
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  }

  function createProgram(vsSrc, fsSrc) {
    const vs = compileShader(gl.VERTEX_SHADER, vsSrc);
    const fs = compileShader(gl.FRAGMENT_SHADER, fsSrc);
    if (!vs || !fs) return null;
    const p = gl.createProgram();
    gl.attachShader(p, vs);
    gl.attachShader(p, fs);
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      console.error('[TextEnhance] Program link error:', gl.getProgramInfoLog(p));
      return null;
    }
    return p;
  }

  function createTexture(w, h) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (w > 0 && h > 0) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }
    return tex;
  }

  function initWebGL2() {
    if (!gl) return false;
    progDenoise = createProgram(VS_QUAD, FS_DENOISE);
    progCas = createProgram(VS_QUAD, FS_CAS);
    if (!progDenoise || !progCas) return false;
    texSource = createTexture(0, 0);
    glReady = true;
    return true;
  }

  function ensureGlSize(w, h) {
    if (glWidth === w && glHeight === h) return;
    glWidth = w;
    glHeight = h;
    glCanvas.width = w;
    glCanvas.height = h;
    hasPrevFrame = false;

    for (let i = 0; i < 2; i++) {
      if (texPing[i]) gl.deleteTexture(texPing[i]);
      if (fboPing[i]) gl.deleteFramebuffer(fboPing[i]);
      texPing[i] = createTexture(w, h);
      fboPing[i] = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fboPing[i]);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texPing[i], 0);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  function updateAutoLevelsAndMotion(mediaEl) {
    const now = performance.now();
    if (now - lastProbeTs < 180) return;
    lastProbeTs = now;

    probeCtx.drawImage(mediaEl, 0, 0, 64, 36);
    const data = probeCtx.getImageData(0, 0, 64, 36).data;
    const n = 64 * 36;
    const gray = new Uint8Array(n);
    const hist = new Uint32Array(256);

    let diffSum = 0;
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      const y = (77 * data[p] + 150 * data[p + 1] + 29 * data[p + 2]) >> 8;
      gray[i] = y;
      hist[y]++;
      if (prevProbeGray) {
        diffSum += Math.abs(y - prevProbeGray[i]);
      }
    }

    if (prevProbeGray) {
      sceneMotionScore = diffSum / (n * 255);
      if (sceneMotionScore < 0.014) {
        if (sceneStillSinceTs === 0) sceneStillSinceTs = now;
      } else {
        sceneStillSinceTs = 0;
        if (sceneMotionScore > 0.022) {
          aiResultValid = false;
          aiGenerationId++;
        }
      }
    }
    prevProbeGray = gray;

    let acc = 0;
    let pLow = 0;
    let pHigh = 255;
    const lowTarget = Math.floor(n * 0.02);
    const highTarget = Math.floor(n * 0.98);
    for (let b = 0; b < 256; b++) {
      acc += hist[b];
      if (acc >= lowTarget && pLow === 0) pLow = b;
      if (acc >= highTarget) {
        pHigh = b;
        break;
      }
    }

    // Conservative, non-clipping black/white bounds (never washes out bright monitors)
    const targetBlack = Math.min(0.08, Math.max(0.0, (pLow / 255) * 0.5));
    const targetWhite = Math.max(0.88, Math.min(1.0, (pHigh / 255) + 0.03));

    autoBlack = autoBlack * 0.85 + targetBlack * 0.15;
    autoWhite = autoWhite * 0.85 + targetWhite * 0.15;
  }

  function scoreTilesByTextDensity(snapCanvas, tiles, srcW, srcH) {
    const sw = scoreCanvas.width;
    const sh = scoreCanvas.height;
    scoreCtx.drawImage(snapCanvas, 0, 0, sw, sh);
    const d = scoreCtx.getImageData(0, 0, sw, sh).data;
    const lum = new Float32Array(sw * sh);
    for (let i = 0, p = 0; i < lum.length; i++, p += 4) {
      lum[i] = 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2];
    }

    const vp = (window.MentorHorizon && window.MentorHorizon.getViewportState)
      ? window.MentorHorizon.getViewportState()
      : null;

    for (const tile of tiles) {
      const x0 = Math.max(1, Math.floor((tile.x / srcW) * sw));
      const y0 = Math.max(1, Math.floor((tile.y / srcH) * sh));
      const x1 = Math.min(sw - 2, Math.ceil(((tile.x + tile.w) / srcW) * sw));
      const y1 = Math.min(sh - 2, Math.ceil(((tile.y + tile.h) / srcH) * sh));
      let edgeSum = 0;
      let brightSum = 0;
      let cnt = 0;
      for (let y = y0; y <= y1; y++) {
        const row = y * sw;
        for (let x = x0; x <= x1; x++) {
          const idx = row + x;
          const e = Math.abs(lum[idx + 1] - lum[idx - 1]) + Math.abs(lum[idx + sw] - lum[idx - sw]);
          if (e > 16) edgeSum += e;
          brightSum += lum[idx];
          cnt++;
        }
      }
      const avgEdge = cnt > 0 ? edgeSum / cnt : 0;
      const avgBright = cnt > 0 ? brightSum / cnt : 0;
      const centerBonus = 1.0 / (1.0 + tile.dist / (srcW * srcW * 0.25));
      let priority = avgEdge * (0.4 + avgBright / 180) + centerBonus * 12;

      if (vp && vp.zoomScale > 1.25 && vp.focusNormX !== undefined) {
        const tx = (tile.x + tile.w * 0.5) / srcW;
        const ty = (tile.y + tile.h * 0.5) / srcH;
        const fd = Math.hypot(tx - vp.focusNormX, ty - vp.focusNormY);
        priority += Math.max(0, 1.0 - fd * 2.2) * 500;
      }
      tile.priority = priority;
    }
    tiles.sort((a, b) => b.priority - a.priority);
  }

  // Strictly feeds RAW unsharpened video frame into Swin2SR x2 at 100% native pixels,
  // and swaps aiResultCanvas ONLY once the full batch finishes cleanly!
  async function runSwin2SrOnRawFrame(src) {
    if (aiWorking || enhanceMode !== 'ai') return;
    const sess = await ensureSwinSession();
    if (!sess) return;

    const isGpu = (swinProvider === 'WebGPU');

    aiWorking = true;
    const genId = ++aiGenerationId;
    const srcW = src.w;
    const srcH = src.h;
    const outW = srcW * 2;
    const outH = srcH * 2;

    const rawSnap = document.createElement('canvas');
    rawSnap.width = srcW;
    rawSnap.height = srcH;
    const rawCtx = rawSnap.getContext('2d', { alpha: false });
    rawCtx.drawImage(src.el, 0, 0, srcW, srcH);

    if (aiWorkCanvas.width !== outW || aiWorkCanvas.height !== outH) {
      aiWorkCanvas.width = outW;
      aiWorkCanvas.height = outH;
    }
    aiWorkCtx.imageSmoothingEnabled = true;
    aiWorkCtx.imageSmoothingQuality = 'high';
    aiWorkCtx.drawImage(rawSnap, 0, 0, outW, outH);

    const PAD = 8;
    const TILE_W = 320;
    const TILE_H = 240;
    const tiles = [];
    for (let y = 0; y < srcH; y += TILE_H) {
      for (let x = 0; x < srcW; x += TILE_W) {
        const w = Math.min(TILE_W, srcW - x);
        const h = Math.min(TILE_H, srcH - y);
        const cx = x + w * 0.5 - srcW * 0.5;
        const cy = y + h * 0.5 - srcH * 0.5;
        tiles.push({ x, y, w, h, dist: cx * cx + cy * cy, priority: 0 });
      }
    }
    scoreTilesByTextDensity(rawSnap, tiles, srcW, srcH);

    const vp = (window.MentorHorizon && window.MentorHorizon.getViewportState)
      ? window.MentorHorizon.getViewportState()
      : null;
    const zoomedIn = Boolean(vp && vp.zoomScale > 1.35);

    let maxTiles = tiles.length;
    if (!isGpu) maxTiles = Math.min(maxTiles, 2);
    else if (zoomedIn) maxTiles = Math.min(maxTiles, 6);

    const activeTiles = tiles.slice(0, maxTiles);
    const inputName = sess.inputNames[0];
    const outputName = sess.outputNames[0];
    let adaptiveLimit = activeTiles.length;
    let completed = 0;

    try {
      for (let t = 0; t < adaptiveLimit; t++) {
        if (genId !== aiGenerationId || enhanceMode !== 'ai') break;
        const tileStartTs = performance.now();
        const tile = activeTiles[t];
        const x0 = Math.max(0, tile.x - PAD);
        const y0 = Math.max(0, tile.y - PAD);
        const x1 = Math.min(srcW, tile.x + tile.w + PAD);
        const y1 = Math.min(srcH, tile.y + tile.h + PAD);
        const rawW = x1 - x0;
        const rawH = y1 - y0;
        const padW = Math.ceil(rawW / 8) * 8;
        const padH = Math.ceil(rawH / 8) * 8;

        tileCanvas.width = padW;
        tileCanvas.height = padH;
        tileCtx.drawImage(rawSnap, x0, y0, rawW, rawH, 0, 0, rawW, rawH);
        if (padW > rawW) {
          tileCtx.drawImage(rawSnap, x1 - 1, y0, 1, rawH, rawW, 0, padW - rawW, rawH);
        }
        if (padH > rawH) {
          tileCtx.drawImage(tileCanvas, 0, rawH - 1, padW, 1, 0, rawH, padW, padH - rawH);
        }

        const rgba = tileCtx.getImageData(0, 0, padW, padH).data;
        const plane = padW * padH;
        const inputArr = new Float32Array(3 * plane);
        for (let i = 0, p = 0; i < plane; i++, p += 4) {
          inputArr[i] = rgba[p] * (1 / 255);
          inputArr[plane + i] = rgba[p + 1] * (1 / 255);
          inputArr[2 * plane + i] = rgba[p + 2] * (1 / 255);
        }

        const { outData, outDims } = await runOrtSerialized(async () => {
          const tensor = new window.ort.Tensor('float32', inputArr, [1, 3, padH, padW]);
          try {
            const outMap = await sess.run({ [inputName]: tensor });
            const outTensor = outMap[outputName];
            const copied = new Float32Array(outTensor.data);
            const dims = Array.from(outTensor.dims);
            if (outTensor && typeof outTensor.dispose === 'function') outTensor.dispose();
            return { outData: copied, outDims: dims };
          } finally {
            if (tensor && typeof tensor.dispose === 'function') tensor.dispose();
          }
        });
        const oH = outDims[2];
        const oW = outDims[3];
        const oPlane = oH * oW;

        if (genId !== aiGenerationId || enhanceMode !== 'ai') break;

        const cropX = (tile.x - x0) * 2;
        const cropY = (tile.y - y0) * 2;
        const cropW = tile.w * 2;
        const cropH = tile.h * 2;

        const imgData = aiWorkCtx.createImageData(cropW, cropH);
        const dst = imgData.data;
        for (let row = 0; row < cropH; row++) {
          const srcRow = (cropY + row) * oW + cropX;
          const dstRow = row * cropW * 4;
          for (let col = 0; col < cropW; col++) {
            const si = srcRow + col;
            const di = dstRow + col * 4;
            const r = outData[si];
            const g = outData[oPlane + si];
            const b = outData[2 * oPlane + si];
            dst[di] = r <= 0 ? 0 : (r >= 1 ? 255 : (r * 255) | 0);
            dst[di + 1] = g <= 0 ? 0 : (g >= 1 ? 255 : (g * 255) | 0);
            dst[di + 2] = b <= 0 ? 0 : (b >= 1 ? 255 : (b * 255) | 0);
            dst[di + 3] = 255;
          }
        }
        aiWorkCtx.putImageData(imgData, tile.x * 2, tile.y * 2);
        completed++;

        if (t === 0 && (performance.now() - tileStartTs) > 450) {
          adaptiveLimit = Math.min(adaptiveLimit, 3);
        }
      }

      // Atomic swap ONLY after batch finished cleanly while scene stayed still
      if (genId === aiGenerationId && completed === adaptiveLimit && completed > 0) {
        if (aiResultCanvas.width !== outW || aiResultCanvas.height !== outH) {
          aiResultCanvas.width = outW;
          aiResultCanvas.height = outH;
        }
        aiResultCtx.drawImage(aiWorkCanvas, 0, 0);
        aiResultSrcW = srcW;
        aiResultSrcH = srcH;
        aiResultValid = true;
        aiDirty = true;
        lastAiCompletedTs = performance.now();
        setStatus(`AI ×2 ${outW}×${outH} (${swinProvider})`);
      }
    } catch (e) {
      console.error('[TextEnhance] Swin2SR error:', e);
    } finally {
      aiWorking = false;
    }
  }

  function getActiveSource() {
    if (camVideoArea && camVideoArea.style.display === 'none') return null;
    if (camRemoteVideo && camRemoteVideo.style.display === 'block' && camRemoteVideo.videoWidth > 0 && camRemoteVideo.readyState >= 2) {
      return { el: camRemoteVideo, w: camRemoteVideo.videoWidth, h: camRemoteVideo.videoHeight, isVideo: true };
    }
    if (camFallbackImage && camFallbackImage.style.display === 'block' && camFallbackImage.naturalWidth > 0) {
      return { el: camFallbackImage, w: camFallbackImage.naturalWidth, h: camFallbackImage.naturalHeight, isVideo: false };
    }
    return null;
  }

  function syncCanvasVisibility(active) {
    if (active) {
      camEnhanceCanvas.style.display = 'block';
      if (camRemoteVideo) {
        camRemoteVideo.style.opacity = '0';
        camRemoteVideo.style.pointerEvents = 'none';
      }
      if (camFallbackImage) {
        camFallbackImage.style.opacity = '0';
        camFallbackImage.style.pointerEvents = 'none';
      }
    } else {
      camEnhanceCanvas.style.display = 'none';
      if (camRemoteVideo) {
        camRemoteVideo.style.opacity = '1';
        camRemoteVideo.style.pointerEvents = '';
      }
      if (camFallbackImage) {
        camFallbackImage.style.opacity = '1';
        camFallbackImage.style.pointerEvents = '';
      }
    }
  }

  function renderFrame() {
    rafId = requestAnimationFrame(renderFrame);

    if (enhanceMode === 'off') {
      syncCanvasVisibility(false);
      return;
    }

    const src = getActiveSource();
    if (!src) {
      syncCanvasVisibility(false);
      return;
    }

    if (!glReady && !initWebGL2()) {
      syncCanvasVisibility(false);
      return;
    }

    // Only run WebGL2 denoise + CAS when a genuinely new video/fallback frame arrives (prevents 4x redundant denoise on 15fps video)
    const modeChanged = (enhanceMode !== lastRenderedMode);
    let hasNewFrame = modeChanged || aiDirty;
    if (!hasNewFrame) {
      if (src.isVideo) {
        if (rvfcActive && videoFrameSeq > 0) {
          hasNewFrame = (videoFrameSeq !== lastRenderedSeq);
        } else {
          hasNewFrame = (src.el.currentTime !== lastRenderedVideoTime);
        }
      } else {
        const fSrc = src.el.src || '';
        hasNewFrame = (fSrc !== lastRenderedFallbackSrc);
      }
    }
    if (!hasNewFrame) {
      if (enhanceMode === 'ai' && !aiWorking && !swinFailed) {
        const nowIdle = performance.now();
        const stillEnough = (sceneStillSinceTs > 0 && (nowIdle - sceneStillSinceTs) > 450);
        const needsRefresh = !aiResultValid || ((nowIdle - lastAiCompletedTs) > 3000);
        if (stillEnough && needsRefresh) {
          runSwin2SrOnRawFrame(src);
        }
      }
      syncCanvasVisibility(true);
      return;
    }

    try {
      lastRenderedMode = enhanceMode;
      aiDirty = false;
      if (src.isVideo) {
        lastRenderedSeq = videoFrameSeq;
        lastRenderedVideoTime = src.el.currentTime;
      } else {
        lastRenderedFallbackSrc = src.el.src || '';
      }
      ensureGlSize(src.w, src.h);
      updateAutoLevelsAndMotion(src.el);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texSource);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src.el);

      const dstIdx = 1 - pingIdx;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fboPing[dstIdx]);
      gl.viewport(0, 0, glWidth, glHeight);
      gl.useProgram(progDenoise);
      gl.uniform1i(gl.getUniformLocation(progDenoise, 'uCurr'), 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, texPing[pingIdx]);
      gl.uniform1i(gl.getUniformLocation(progDenoise, 'uPrev'), 1);
      gl.uniform1f(gl.getUniformLocation(progDenoise, 'uHasPrev'), hasPrevFrame ? 1.0 : 0.0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      pingIdx = dstIdx;
      hasPrevFrame = true;

      const isDoc = (enhanceMode === 'doc');
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, glWidth, glHeight);
      gl.useProgram(progCas);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texPing[pingIdx]);
      gl.uniform1i(gl.getUniformLocation(progCas, 'uTex'), 0);
      gl.uniform2f(gl.getUniformLocation(progCas, 'uTexel'), 1.0 / glWidth, 1.0 / glHeight);
      gl.uniform1f(gl.getUniformLocation(progCas, 'uBlack'), autoBlack);
      gl.uniform1f(gl.getUniformLocation(progCas, 'uWhite'), autoWhite);
      const sharpVal = customCasSharpness !== null ? customCasSharpness : (isDoc ? 0.72 : 0.50);
      gl.uniform1f(gl.getUniformLocation(progCas, 'uSharpness'), sharpVal);
      gl.uniform1f(gl.getUniformLocation(progCas, 'uDocMode'), isDoc ? 1.0 : 0.0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      const now = performance.now();
      if (enhanceMode === 'ai' && !aiWorking && !swinFailed) {
        const stillEnough = (sceneStillSinceTs > 0 && (now - sceneStillSinceTs) > 450);
        const needsRefresh = !aiResultValid || ((now - lastAiCompletedTs) > 3000);
        if (stillEnough && needsRefresh) {
          runSwin2SrOnRawFrame(src);
        }
      }

      if (enhanceMode === 'ai' && aiResultValid && aiResultSrcW === src.w && aiResultSrcH === src.h) {
        if (camEnhanceCanvas.width !== aiResultCanvas.width || camEnhanceCanvas.height !== aiResultCanvas.height) {
          camEnhanceCanvas.width = aiResultCanvas.width;
          camEnhanceCanvas.height = aiResultCanvas.height;
          if (window.MentorHorizon) window.MentorHorizon.refresh();
        }
        dispCtx.drawImage(aiResultCanvas, 0, 0);
      } else {
        if (camEnhanceCanvas.width !== glWidth || camEnhanceCanvas.height !== glHeight) {
          camEnhanceCanvas.width = glWidth;
          camEnhanceCanvas.height = glHeight;
          if (window.MentorHorizon) window.MentorHorizon.refresh();
        }
        dispCtx.drawImage(glCanvas, 0, 0);
      }
      syncCanvasVisibility(true);
    } catch (err) {
      console.error('[TextEnhance] renderFrame error, falling back to raw video:', err);
      syncCanvasVisibility(false);
    }
  }

  function applyMode(mode) {
    enhanceMode = mode;
    aiResultValid = false;
    aiDirty = true;
    lastRenderedSeq = -1;
    lastRenderedVideoTime = -1;
    lastRenderedFallbackSrc = '';
    aiGenerationId++;
    if (mode === 'off') {
      setStatus('');
      syncCanvasVisibility(false);
    } else if (mode === 'webgl') {
      setStatus('WebGL2 CAS 60fps');
    } else if (mode === 'doc') {
      setStatus('📖 Контраст 60fps');
    } else {
      setStatus(swinSession ? `AI ×2 (${swinProvider})` : 'Загрузка Swin2SR...');
      ensureSwinSession();
    }
    if (window.MentorHorizon) window.MentorHorizon.refresh();
  }

  if (enhanceModeSelect) {
    enhanceModeSelect.addEventListener('change', () => {
      applyMode(enhanceModeSelect.value);
    });
  }

  if (enhanceMode === 'webgl') setStatus('WebGL2 CAS 60fps');
  else if (enhanceMode === 'doc') setStatus('📖 Контраст 60fps');
  rafId = requestAnimationFrame(renderFrame);

  window.MentorTextEnhance = {
    isActive: () => enhanceMode !== 'off',
    setMode: (m) => {
      if (enhanceModeSelect) enhanceModeSelect.value = m;
      applyMode(m);
    },
    setCasSharpness: (pct) => {
      const n = Math.max(0, Math.min(100, Number(pct) || 0));
      customCasSharpness = n / 100;
      aiDirty = true;
    },
    onCameraStreamStarted: () => {
      attachVideoFrameObserver();
      lastRenderedSeq = -1;
      lastRenderedVideoTime = -1;
      hasPrevFrame = false;
      if (enhanceMode === 'ai' && !swinSession && !swinLoading && !swinFailed) {
        ensureSwinSession();
      }
    }
  };
})();

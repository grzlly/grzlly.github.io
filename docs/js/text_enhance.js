/**
 * MentorLink — 2026 Pro GPU + Neural Text Enhancement Engine
 * - 60fps WebGL2 Pipeline:
 *     1) Multi-frame temporal noise averaging (static SNR boost, instant motion reset)
 *     2) YCbCr chroma denoise (eliminates LCD rainbow moire & MJPEG 4:2:0 color bleed)
 *     3) Local Adaptive Retinex Contrast (prevents dark-room monitor blowouts, boosts faint letters)
 *     4) Edge-guided AMD FidelityFX CAS + Document High-Contrast mode
 * - Neural Super-Resolution (WebGPU / WASM, serialized via window.MentorOrtRun):
 *     - Fast mode: Swin2SR Lightweight x2 (7.7 MB) with Text-Density & Zoom-ROI tile priority
 *     - Ultra Deblur mode: Swin2SR Real-World BSRGAN x4 (50 MB) trained on optical blur + JPEG/H.264 degradation
 */
(function () {
  'use strict';

  const ORT_CDN = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/ort.all.min.js';
  const ORT_WASM_BASE = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/';
  const SWIN2SR_X2_URL = 'https://huggingface.co/Xenova/swin2SR-lightweight-x2-64/resolve/main/onnx/model.onnx';
  const BSRGAN_X4_URL = 'https://huggingface.co/Xenova/swin2SR-realworld-sr-x4-64-bsrgan-psnr/resolve/main/onnx/model.onnx';
  const MODEL_CACHE_NAME = 'mentorlink-ai-models-v1';

  const camVideoArea = document.getElementById('camVideoArea');
  const camRemoteVideo = document.getElementById('camRemoteVideo');
  const camFallbackImage = document.getElementById('camFallbackImage');
  const camEnhanceCanvas = document.getElementById('camEnhanceCanvas');
  const enhanceModeSelect = document.getElementById('enhanceModeSelect');
  const enhanceStatusText = document.getElementById('enhanceStatusText');

  if (!camEnhanceCanvas) return;

  let enhanceMode = enhanceModeSelect ? enhanceModeSelect.value : 'ai';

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

  let autoBlack = 0.02;
  let autoWhite = 0.98;
  let autoGamma = 1.0;

  // Two neural sessions: 'ai' (Swin2SR x2) and 'bsrgan' (Real-World BSRGAN x4)
  const sessions = { ai: null, bsrgan: null };
  const providers = { ai: '', bsrgan: '' };
  const loadingFlags = { ai: false, bsrgan: false };
  const failedFlags = { ai: false, bsrgan: false };

  let aiWorking = false;
  let aiResultCanvas = document.createElement('canvas');
  let aiResultCtx = aiResultCanvas.getContext('2d', { alpha: false });
  let aiResultValid = false;
  let aiResultSrcW = 0;
  let aiResultSrcH = 0;
  let aiResultMode = '';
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
        setStatus(`${label}: ${Math.round((received / total) * 100)}% (${(received / 1048576).toFixed(1)} МБ)`);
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

  async function ensureNeuralSession(modeKey) {
    if (sessions[modeKey]) return sessions[modeKey];
    if (loadingFlags[modeKey] || failedFlags[modeKey]) return null;
    loadingFlags[modeKey] = true;
    const isBsrgan = (modeKey === 'bsrgan');
    const url = isBsrgan ? BSRGAN_X4_URL : SWIN2SR_X2_URL;
    const label = isBsrgan ? 'BSRGAN ×4 (50МБ)' : 'Swin2SR ×2';
    try {
      const ort = await loadOrt();
      const buf = await fetchCachedModel(url, label);
      setStatus(`${label}: запуск GPU...`);
      const hasWebGpu = ('gpu' in navigator);
      if (hasWebGpu) {
        try {
          sessions[modeKey] = await runOrtSerialized(() => ort.InferenceSession.create(buf, {
            executionProviders: ['webgpu', 'wasm']
          }));
          providers[modeKey] = 'GPU WebGPU';
          setStatus(isBsrgan ? 'BSRGAN ×4 (WebGPU)' : 'AI ×2 (WebGPU)');
          return sessions[modeKey];
        } catch (gpuErr) {
          console.warn('[TextEnhance] WebGPU init fallback to WASM:', gpuErr);
        }
      }
      sessions[modeKey] = await runOrtSerialized(() => ort.InferenceSession.create(buf, { executionProviders: ['wasm'] }));
      providers[modeKey] = 'WASM';
      setStatus(isBsrgan ? 'BSRGAN ×4 (CPU)' : 'AI ×2 (CPU)');
      return sessions[modeKey];
    } catch (err) {
      console.error('[TextEnhance] Neural model load failed:', modeKey, err);
      failedFlags[modeKey] = true;
      setStatus('WebGL2 Pro (60fps)');
      return null;
    } finally {
      loadingFlags[modeKey] = false;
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

  // Pass 1: Temporal Multi-Frame Averaging + YCbCr Chroma Denoise (kills cheap CMOS grain & LCD rainbow moire)
  const FS_DENOISE = `#version 300 es
    precision highp float;
    in vec2 vUv;
    uniform sampler2D uCurr;
    uniform sampler2D uPrev;
    uniform vec2 uTexel;
    uniform float uHasPrev;
    out vec4 outColor;

    vec3 rgb2ycbcr(vec3 c) {
      float y  =  0.299 * c.r + 0.587 * c.g + 0.114 * c.b;
      float cb = -0.169 * c.r - 0.331 * c.g + 0.500 * c.b;
      float cr =  0.500 * c.r - 0.419 * c.g - 0.081 * c.b;
      return vec3(y, cb, cr);
    }

    vec3 ycbcr2rgb(vec3 ycc) {
      float r = ycc.x + 1.402 * ycc.z;
      float g = ycc.x - 0.344136 * ycc.y - 0.714136 * ycc.z;
      float b = ycc.x + 1.772 * ycc.y;
      return clamp(vec3(r, g, b), 0.0, 1.0);
    }

    void main() {
      vec2 uvFlip = vec2(vUv.x, 1.0 - vUv.y);
      vec3 c = texture(uCurr, vUv).rgb;

      // Soft chroma-only blur across 5-tap cross to suppress LCD subpixel rainbow / MJPEG color blotches
      vec3 cL = texture(uCurr, vUv + vec2(-uTexel.x * 1.5, 0.0)).rgb;
      vec3 cR = texture(uCurr, vUv + vec2( uTexel.x * 1.5, 0.0)).rgb;
      vec3 cU = texture(uCurr, vUv + vec2(0.0, -uTexel.y * 1.5)).rgb;
      vec3 cD = texture(uCurr, vUv + vec2(0.0,  uTexel.y * 1.5)).rgb;
      vec3 ycc0 = rgb2ycbcr(c);
      vec2 avgChroma = (ycc0.yz * 2.0 + rgb2ycbcr(cL).yz + rgb2ycbcr(cR).yz + rgb2ycbcr(cU).yz + rgb2ycbcr(cD).yz) / 6.0;
      vec3 chromaClean = ycbcr2rgb(vec3(ycc0.x, mix(ycc0.yz, avgChroma, 0.65)));

      if (uHasPrev < 0.5) {
        outColor = vec4(chromaClean, 1.0);
        return;
      }
      vec3 p = texture(uPrev, uvFlip).rgb;
      float diff = length(chromaClean - p);
      // Strong static noise averaging (~6-7 frames SNR boost), instant snap on motion
      float alpha = mix(0.16, 1.0, smoothstep(0.028, 0.11, diff));
      vec3 blended = mix(p, chromaClean, alpha);
      outColor = vec4(blended, 1.0);
    }
  `;

  // Pass 2: Local Adaptive Retinex Illumination + Edge-Guided FidelityFX CAS + Document Mode
  const FS_CAS = `#version 300 es
    precision highp float;
    in vec2 vUv;
    uniform sampler2D uTex;
    uniform vec2 uTexel;
    uniform float uBlack;
    uniform float uWhite;
    uniform float uGamma;
    uniform float uSharpness;
    uniform float uDocMode;
    out vec4 outColor;

    float luma(vec3 c) {
      return dot(c, vec3(0.299, 0.587, 0.114));
    }

    vec3 applyTone(vec3 rgb, float localMean) {
      float span = max(0.32, uWhite - uBlack);
      vec3 norm = clamp((rgb - vec3(uBlack)) / span, 0.0, 1.0);
      norm = pow(norm, vec3(uGamma));

      // Local Retinex contrast around normalized neighborhood mean: makes faint text pop without clipping bright monitors
      float normMean = pow(clamp((localMean - uBlack) / span, 0.0, 1.0), uGamma);
      float y = luma(norm);
      float localDetail = y - normMean;
      float boost = mix(0.38, 1.15, uDocMode);
      float targetY = clamp(y + localDetail * boost, 0.0, 1.0);

      // Gentle highlight protection so white screens stay readable
      targetY = mix(targetY, targetY * targetY * (3.0 - 2.0 * targetY), mix(0.14, 0.35, uDocMode));

      float ratio = (y > 0.002) ? (targetY / y) : 1.0;
      vec3 outRgb = clamp(norm * ratio, 0.0, 1.0);

      if (uDocMode > 0.5) {
        // Document clarity: slight desaturation + ink/background separation
        float oy = luma(outRgb);
        outRgb = mix(outRgb, vec3(oy), 0.72);
        float rel = oy - normMean;
        float docY = clamp(0.55 + rel * 2.4 + (oy - 0.5) * 0.45, 0.0, 1.0);
        outRgb = mix(outRgb, vec3(docY), 0.55);
      }
      return outRgb;
    }

    void main() {
      vec2 uv = vec2(vUv.x, 1.0 - vUv.y);

      // Wide local illumination estimate (8 taps at +-5px & +-14px)
      float m = 0.0;
      m += luma(texture(uTex, uv + vec2(-5.0, -5.0) * uTexel).rgb);
      m += luma(texture(uTex, uv + vec2( 5.0, -5.0) * uTexel).rgb);
      m += luma(texture(uTex, uv + vec2(-5.0,  5.0) * uTexel).rgb);
      m += luma(texture(uTex, uv + vec2( 5.0,  5.0) * uTexel).rgb);
      m += luma(texture(uTex, uv + vec2(-14.0, 0.0) * uTexel).rgb);
      m += luma(texture(uTex, uv + vec2( 14.0, 0.0) * uTexel).rgb);
      m += luma(texture(uTex, uv + vec2(0.0, -14.0) * uTexel).rgb);
      m += luma(texture(uTex, uv + vec2(0.0,  14.0) * uTexel).rgb);
      float localMean = m * 0.125;

      vec3 e = applyTone(texture(uTex, uv).rgb, localMean);
      vec3 b = applyTone(texture(uTex, uv + vec2( 0.0, -uTexel.y)).rgb, localMean);
      vec3 d = applyTone(texture(uTex, uv + vec2(-uTexel.x,  0.0)).rgb, localMean);
      vec3 f = applyTone(texture(uTex, uv + vec2( uTexel.x,  0.0)).rgb, localMean);
      vec3 h = applyTone(texture(uTex, uv + vec2( 0.0,  uTexel.y)).rgb, localMean);

      // AMD FidelityFX CAS (adaptive edge sharpening without halos)
      vec3 mn = min(min(min(d, e), min(f, b)), h);
      vec3 mx = max(max(max(d, e), max(f, b)), h);

      vec3 rcpM = 1.0 / max(mx, vec3(0.0001));
      vec3 amp = clamp(min(mn, 1.0 - mx) * rcpM, 0.0, 1.0);
      amp = sqrt(amp);

      float peak = -1.0 / mix(8.0, 4.6, uSharpness);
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
    if (now - lastProbeTs < 200) return;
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
      // Tolerant to micro hand tremor on USB camera so neural SR completes reliably
      if (sceneMotionScore < 0.028) {
        if (sceneStillSinceTs === 0) sceneStillSinceTs = now;
      } else {
        sceneStillSinceTs = 0;
        if (sceneMotionScore > 0.055) {
          aiResultValid = false;
          aiGenerationId++;
        }
      }
    }
    prevProbeGray = gray;

    let acc = 0;
    let pLow = 0;
    let pHigh = 255;
    const lowTarget = Math.floor(n * 0.04);
    const highTarget = Math.floor(n * 0.96);
    for (let b = 0; b < 256; b++) {
      acc += hist[b];
      if (acc >= lowTarget && pLow === 0) pLow = b;
      if (acc >= highTarget) {
        pHigh = b;
        break;
      }
    }

    const targetBlack = Math.min(0.18, Math.max(0.0, (pLow / 255) * 0.72));
    const targetWhite = Math.max(0.74, Math.min(1.0, (pHigh / 255) + 0.04));
    const meanBrightness = (pLow + pHigh) / 510;
    const targetGamma = (meanBrightness > 0.62) ? 1.12 : (meanBrightness < 0.34 ? 0.92 : 1.02);

    autoBlack = autoBlack * 0.8 + targetBlack * 0.2;
    autoWhite = autoWhite * 0.8 + targetWhite * 0.2;
    autoGamma = autoGamma * 0.8 + targetGamma * 0.2;
  }

  // Score tiles by text/edge density + brightness (so neural SR enhances the actual monitor/paper FIRST, not dark desk)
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
          const gx = Math.abs(lum[idx + 1] - lum[idx - 1]);
          const gy = Math.abs(lum[idx + sw] - lum[idx - sw]);
          const e = gx + gy;
          if (e > 16) edgeSum += e;
          brightSum += lum[idx];
          cnt++;
        }
      }
      const avgEdge = cnt > 0 ? edgeSum / cnt : 0;
      const avgBright = cnt > 0 ? brightSum / cnt : 0;
      const centerBonus = 1.0 / (1.0 + tile.dist / (srcW * srcW * 0.25));
      let priority = avgEdge * (0.4 + avgBright / 180) + centerBonus * 12;

      // If user zoomed in, strongly prioritize tiles near the zoomed focus point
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

  async function runNeuralSrOnCurrentFrame() {
    const isBsrgan = (enhanceMode === 'bsrgan');
    const isSwin2 = (enhanceMode === 'ai');
    if (aiWorking || (!isBsrgan && !isSwin2)) return;
    if (!glReady || glWidth <= 0 || glHeight <= 0) return;

    const modeKey = isBsrgan ? 'bsrgan' : 'ai';
    const sess = await ensureNeuralSession(modeKey);
    if (!sess) return;

    const isGpu = (providers[modeKey] === 'GPU WebGPU');

    aiWorking = true;
    const genId = ++aiGenerationId;
    const srcW = glWidth;
    const srcH = glHeight;
    const outW = srcW * 2;
    const outH = srcH * 2;

    const snapCanvas = document.createElement('canvas');
    snapCanvas.width = srcW;
    snapCanvas.height = srcH;
    const snapCtx = snapCanvas.getContext('2d', { alpha: false });
    snapCtx.drawImage(glCanvas, 0, 0);

    if (aiResultCanvas.width !== outW || aiResultCanvas.height !== outH) {
      aiResultCanvas.width = outW;
      aiResultCanvas.height = outH;
    }
    aiResultCtx.imageSmoothingEnabled = true;
    aiResultCtx.imageSmoothingQuality = 'high';
    aiResultCtx.drawImage(snapCanvas, 0, 0, outW, outH);

    // BSRGAN x4 uses 256x192 tiles downscaled 0.5x -> 128x96 -> BSRGAN x4 -> 512x384 (=2x net crisp deblur!)
    // Swin2SR x2 uses 320x240 native tiles -> 640x480 (=2x net)
    const PAD = 8;
    const TILE_W = isBsrgan ? 256 : 320;
    const TILE_H = isBsrgan ? 192 : 240;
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
    scoreTilesByTextDensity(snapCanvas, tiles, srcW, srcH);

    const vp = (window.MentorHorizon && window.MentorHorizon.getViewportState)
      ? window.MentorHorizon.getViewportState()
      : null;
    const zoomedIn = Boolean(vp && vp.zoomScale > 1.35);

    let maxTiles = tiles.length;
    if (!isGpu) maxTiles = Math.min(maxTiles, 2);
    else if (zoomedIn) maxTiles = Math.min(maxTiles, isBsrgan ? 4 : 6);
    else if (isBsrgan) maxTiles = Math.min(maxTiles, 10);

    const activeTiles = tiles.slice(0, maxTiles);
    const inputName = sess.inputNames[0];
    const outputName = sess.outputNames[0];
    let adaptiveLimit = activeTiles.length;

    try {
      for (let t = 0; t < adaptiveLimit; t++) {
        if (genId !== aiGenerationId || enhanceMode !== modeKey) {
          break;
        }
        const tileStartTs = performance.now();
        const tile = activeTiles[t];
        const x0 = Math.max(0, tile.x - PAD);
        const y0 = Math.max(0, tile.y - PAD);
        const x1 = Math.min(srcW, tile.x + tile.w + PAD);
        const y1 = Math.min(srcH, tile.y + tile.h + PAD);
        const rawW = x1 - x0;
        const rawH = y1 - y0;

        // For BSRGAN x4: feed 0.5x into 4x model => net 2x output, crushing defocus blur + JPEG blocks
        const feedScale = isBsrgan ? 0.5 : 1.0;
        const inW = Math.max(16, Math.round(rawW * feedScale));
        const inH = Math.max(16, Math.round(rawH * feedScale));
        const padW = Math.ceil(inW / 8) * 8;
        const padH = Math.ceil(inH / 8) * 8;

        tileCanvas.width = padW;
        tileCanvas.height = padH;
        tileCtx.imageSmoothingEnabled = true;
        tileCtx.imageSmoothingQuality = 'high';
        tileCtx.drawImage(snapCanvas, x0, y0, rawW, rawH, 0, 0, inW, inH);
        if (padW > inW) {
          tileCtx.drawImage(tileCanvas, inW - 1, 0, 1, inH, inW, 0, padW - inW, inH);
        }
        if (padH > inH) {
          tileCtx.drawImage(tileCanvas, 0, inH - 1, padW, 1, 0, inH, padW, padH - inH);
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
        const netScaleX = oW / (padW / feedScale);
        const netScaleY = oH / (padH / feedScale);

        if (genId !== aiGenerationId || enhanceMode !== modeKey) break;

        const cropX = Math.max(0, Math.round((tile.x - x0) * netScaleX));
        const cropY = Math.max(0, Math.round((tile.y - y0) * netScaleY));
        const cropW = Math.min(oW - cropX, Math.round(tile.w * netScaleX));
        const cropH = Math.min(oH - cropY, Math.round(tile.h * netScaleY));
        if (cropW <= 0 || cropH <= 0) continue;

        const imgData = aiResultCtx.createImageData(cropW, cropH);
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
        aiResultCtx.putImageData(imgData, tile.x * 2, tile.y * 2);
        aiResultSrcW = srcW;
        aiResultSrcH = srcH;
        aiResultMode = modeKey;
        aiResultValid = true;

        // Auto-adapt to weaker GPUs: if 1 tile takes >550ms, keep focus on top 3 text-rich tiles
        if (t === 0 && (performance.now() - tileStartTs) > 550) {
          adaptiveLimit = Math.min(adaptiveLimit, 3);
        }
      }

      if (genId === aiGenerationId && aiResultValid) {
        lastAiCompletedTs = performance.now();
        const tag = isBsrgan ? 'BSRGAN ×4' : 'AI ×2';
        setStatus(`${tag} ${outW}×${outH} (${providers[modeKey]})`);
      }
    } catch (e) {
      console.error('[TextEnhance] Neural SR error:', e);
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

    try {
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
      gl.uniform2f(gl.getUniformLocation(progDenoise, 'uTexel'), 1.0 / glWidth, 1.0 / glHeight);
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
      gl.uniform1f(gl.getUniformLocation(progCas, 'uGamma'), autoGamma);
      gl.uniform1f(gl.getUniformLocation(progCas, 'uSharpness'), isDoc ? 1.0 : 0.90);
      gl.uniform1f(gl.getUniformLocation(progCas, 'uDocMode'), isDoc ? 1.0 : 0.0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      const isNeural = (enhanceMode === 'ai' || enhanceMode === 'bsrgan');
      const now = performance.now();
      if (isNeural && !aiWorking && !failedFlags[enhanceMode]) {
        const stillEnough = (sceneStillSinceTs > 0 && (now - sceneStillSinceTs) > 220);
        const needsRefresh = !aiResultValid || aiResultMode !== enhanceMode || ((now - lastAiCompletedTs) > 2000);
        if (stillEnough && needsRefresh) {
          runNeuralSrOnCurrentFrame();
        }
      }

      if (isNeural && aiResultValid && aiResultMode === enhanceMode && aiResultSrcW === src.w && aiResultSrcH === src.h) {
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
    aiGenerationId++;
    if (mode === 'off') {
      setStatus('');
      syncCanvasVisibility(false);
    } else if (mode === 'webgl') {
      setStatus('WebGL2 Pro 60fps');
    } else if (mode === 'doc') {
      setStatus('📖 Документ 60fps');
    } else if (mode === 'bsrgan') {
      setStatus(sessions.bsrgan ? `BSRGAN ×4 (${providers.bsrgan})` : 'Загрузка BSRGAN ×4...');
      ensureNeuralSession('bsrgan');
    } else {
      setStatus(sessions.ai ? `AI ×2 (${providers.ai})` : 'Загрузка Swin2SR...');
      ensureNeuralSession('ai');
    }
    if (window.MentorHorizon) window.MentorHorizon.refresh();
  }

  if (enhanceModeSelect) {
    enhanceModeSelect.addEventListener('change', () => {
      applyMode(enhanceModeSelect.value);
    });
  }

  if (enhanceMode === 'webgl') setStatus('WebGL2 Pro 60fps');
  else if (enhanceMode === 'doc') setStatus('📖 Документ 60fps');
  rafId = requestAnimationFrame(renderFrame);

  window.MentorTextEnhance = {
    isActive: () => enhanceMode !== 'off',
    setMode: (m) => {
      if (enhanceModeSelect) enhanceModeSelect.value = m;
      applyMode(m);
    },
    onCameraStreamStarted: () => {
      if ((enhanceMode === 'ai' || enhanceMode === 'bsrgan') && !sessions[enhanceMode] && !loadingFlags[enhanceMode] && !failedFlags[enhanceMode]) {
        ensureNeuralSession(enhanceMode);
      }
    }
  };
})();

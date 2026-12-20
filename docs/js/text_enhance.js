/**
 * MentorLink — Fully Automatic GPU + AI Text Enhancement Engine (WebGL2 60fps + Swin2SR x2 WebGPU/WASM)
 * Works on BOTH RTX GPUs (full-frame 2x QHD Swin2SR) and non-RTX / integrated GPUs (WebGL2 60fps + adaptive center Swin2SR).
 */
(function () {
  'use strict';

  const ORT_CDN = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/ort.all.min.js';
  const ORT_WASM_BASE = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/';
  const SWIN2SR_URL = 'https://huggingface.co/Xenova/swin2SR-lightweight-x2-64/resolve/main/onnx/model.onnx';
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

  let swinSession = null;
  let swinProvider = '';
  let swinLoading = false;
  let swinFailed = false;
  let aiWorking = false;
  let aiResultCanvas = document.createElement('canvas');
  let aiResultCtx = aiResultCanvas.getContext('2d', { alpha: false });
  let aiResultValid = false;
  let aiResultSrcW = 0;
  let aiResultSrcH = 0;
  let aiGenerationId = 0;
  let lastAiCompletedTs = 0;

  const tileCanvas = document.createElement('canvas');
  const tileCtx = tileCanvas.getContext('2d', { willReadFrequently: true });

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
      const buf = await fetchCachedModel(SWIN2SR_URL, 'Swin2SR ×2');
      setStatus('Swin2SR: запуск GPU...');
      const hasWebGpu = ('gpu' in navigator);
      if (hasWebGpu) {
        try {
          swinSession = await runOrtSerialized(() => ort.InferenceSession.create(buf, {
            executionProviders: ['webgpu', 'wasm']
          }));
          swinProvider = 'GPU WebGPU';
          setStatus('AI ×2 (WebGPU)');
          return swinSession;
        } catch (gpuErr) {
          console.warn('[TextEnhance] WebGPU init fallback to WASM:', gpuErr);
        }
      }
      swinSession = await runOrtSerialized(() => ort.InferenceSession.create(buf, { executionProviders: ['wasm'] }));
      swinProvider = 'WASM';
      setStatus('AI ×2 (CPU)');
      return swinSession;
    } catch (err) {
      console.error('[TextEnhance] Swin2SR load failed:', err);
      swinFailed = true;
      setStatus('WebGL2 CAS (60fps)');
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
      float alpha = mix(0.28, 1.0, smoothstep(0.035, 0.13, diff));
      vec3 blended = mix(p, c, alpha);
      outColor = vec4(blended, 1.0);
    }
  `;

  const FS_CAS = `#version 300 es
    precision highp float;
    in vec2 vUv;
    uniform sampler2D uTex;
    uniform vec2 uTexel;
    uniform float uBlack;
    uniform float uWhite;
    uniform float uGamma;
    uniform float uSharpness;
    out vec4 outColor;

    vec3 applyAutoLevels(vec3 rgb) {
      float span = max(0.28, uWhite - uBlack);
      vec3 norm = clamp((rgb - vec3(uBlack)) / span, 0.0, 1.0);
      norm = pow(norm, vec3(uGamma));
      float lum = dot(norm, vec3(0.299, 0.587, 0.114));
      float sLum = mix(lum, lum * lum * (3.0 - 2.0 * lum), 0.22);
      float ratio = (lum > 0.001) ? (sLum / lum) : 1.0;
      return clamp(norm * ratio, 0.0, 1.0);
    }

    vec3 sampleLevel(vec2 uv) {
      return applyAutoLevels(texture(uTex, uv).rgb);
    }

    void main() {
      vec2 uv = vec2(vUv.x, 1.0 - vUv.y);
      vec3 e = sampleLevel(uv);
      vec3 b = sampleLevel(uv + vec2( 0.0, -uTexel.y));
      vec3 d = sampleLevel(uv + vec2(-uTexel.x,  0.0));
      vec3 f = sampleLevel(uv + vec2( uTexel.x,  0.0));
      vec3 h = sampleLevel(uv + vec2( 0.0,  uTexel.y));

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
    if (now - lastProbeTs < 220) return;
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
      if (sceneMotionScore < 0.016) {
        if (sceneStillSinceTs === 0) sceneStillSinceTs = now;
      } else {
        sceneStillSinceTs = 0;
        if (sceneMotionScore > 0.032) {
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

    const targetBlack = Math.min(0.24, Math.max(0.0, (pLow / 255) * 0.85));
    const targetWhite = Math.max(0.68, Math.min(1.0, (pHigh / 255) + 0.03));
    const meanBrightness = (pLow + pHigh) / 510;
    const targetGamma = (meanBrightness > 0.58) ? 1.14 : (meanBrightness < 0.35 ? 0.92 : 1.04);

    autoBlack = autoBlack * 0.8 + targetBlack * 0.2;
    autoWhite = autoWhite * 0.8 + targetWhite * 0.2;
    autoGamma = autoGamma * 0.8 + targetGamma * 0.2;
  }

  async function runSwin2SrOnCurrentFrame() {
    if (aiWorking || enhanceMode !== 'ai') return;
    if (!glReady || glWidth <= 0 || glHeight <= 0) return;

    const sess = await ensureSwinSession();
    if (!sess) return;

    const centerOnly = (swinProvider !== 'GPU WebGPU');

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
        tiles.push({ x, y, w, h, dist: cx * cx + cy * cy });
      }
    }
    tiles.sort((a, b) => a.dist - b.dist);
    const activeTiles = centerOnly ? tiles.slice(0, 2) : tiles;

    const inputName = sess.inputNames[0];
    const outputName = sess.outputNames[0];
    let adaptiveLimit = activeTiles.length;

    try {
      for (let t = 0; t < adaptiveLimit; t++) {
        if (genId !== aiGenerationId || enhanceMode !== 'ai') {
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
        const padW = Math.ceil(rawW / 8) * 8;
        const padH = Math.ceil(rawH / 8) * 8;

        tileCanvas.width = padW;
        tileCanvas.height = padH;
        tileCtx.drawImage(snapCanvas, x0, y0, rawW, rawH, 0, 0, rawW, rawH);
        if (padW > rawW) {
          tileCtx.drawImage(snapCanvas, x1 - 1, y0, 1, rawH, rawW, 0, padW - rawW, rawH);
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
        aiResultValid = true;

        // Auto-adapt to weak/integrated GPUs (non-RTX): if 1 tile takes >450ms, keep focus on central 2 tiles
        if (t === 0 && (performance.now() - tileStartTs) > 450) {
          adaptiveLimit = Math.min(adaptiveLimit, 2);
        }
      }

      if (genId === aiGenerationId && aiResultValid) {
        lastAiCompletedTs = performance.now();
        setStatus(`AI ×2 ${outW}×${outH} (${swinProvider})`);
      }
    } catch (e) {
      console.error('[TextEnhance] Swin2SR inference error:', e);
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
      gl.uniform1f(gl.getUniformLocation(progDenoise, 'uHasPrev'), hasPrevFrame ? 1.0 : 0.0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      pingIdx = dstIdx;
      hasPrevFrame = true;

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
      gl.uniform1f(gl.getUniformLocation(progCas, 'uSharpness'), 0.85);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      const now = performance.now();
      if (enhanceMode === 'ai' && !aiWorking && !swinFailed) {
        const stillEnough = (sceneStillSinceTs > 0 && (now - sceneStillSinceTs) > 260);
        const needsRefresh = !aiResultValid || ((now - lastAiCompletedTs) > 2200);
        if (stillEnough && needsRefresh) {
          runSwin2SrOnCurrentFrame();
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
    aiGenerationId++;
    if (mode === 'off') {
      setStatus('');
      syncCanvasVisibility(false);
    } else if (mode === 'webgl') {
      setStatus('WebGL2 CAS 60fps');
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
  rafId = requestAnimationFrame(renderFrame);

  window.MentorTextEnhance = {
    isActive: () => enhanceMode !== 'off',
    setMode: (m) => {
      if (enhanceModeSelect) enhanceModeSelect.value = m;
      applyMode(m);
    },
    onCameraStreamStarted: () => {
      if (enhanceMode === 'ai' && !swinSession && !swinLoading && !swinFailed) {
        ensureSwinSession();
      }
    }
  };
})();

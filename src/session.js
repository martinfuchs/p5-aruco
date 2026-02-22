// ─── AR Session ──────────────────────────────────────────────────────────────

import { VERSION } from './version.js';
import { SingleMarkerBoard } from './board.js';
import { MarkerTracker } from './tracker.js';
import { ARProjection } from './projection.js';
import { DebugDraw, DebugGraph, DebugLogger } from './debug.js';
import { _quadCenter, _quadMarkerSize, _quadAngles, _quadGeometry, _reconstructQuad, _findDarkBlobInCircle, OneEuroFilter, stopCamera } from './utils.js';

// High-level session that orchestrates the full AR pipeline:
// camera → marker detection → board tracking → projection → debug drawing.
//
// Usage (p5 addon — initAR() is on p5.prototype):
//   function setup() { ar = initAR({ ... }); }
//   function draw() {
//     if (ar.beginARScene()) { /* draw 3D content */ }
//     ar.endARScene();
//   }
export class ARP5Session {
  constructor(p5Instance, options = {}) {
    this.p = p5Instance;
    this.options = options;

    // Blob fallback: tracks a distinctive feature inside the marker as backup when ArUco is briefly lost.
    this._blobFallback = {
      enabled: false,
      radiusScale: 0.8, minArea: 4, maxAreaFrac: 0.25, maxHoldMs: 800,
      lastArucoQuad: null, lastArucoCenter: null, lastMarkerSize: null, lastArucoMs: 0,
      lastBlobPos: null, offset: null, lastBlobMs: 0, usingFallback: false, debug: null
    };

    // Detection timeout: hide AR scene after N ms without ArUco detection,
    // or immediately when marker is smaller than minSizePx.
    this._detectionTimeout = { hideAfterMs: 500, minSizePx: 50, lastSeenMs: 0 };
    this._lastValidCorners = null;

    // Quad geometry smoothing.
    // Angles get a moderate 1€ filter. Edge lengths, heading, and center
    // use adaptive cutoff gated by the angle-change rate: when perspective
    // is static they lock tight (no jitter); when it changes they follow.
    const aOpts = { minCutoff: 0.3, beta: 0.01, dCutoff: 1.0 };
    const gOpts = { minCutoff: 0.01, beta: 0.0, dCutoff: 1.0 };
    const cOpts = { minCutoff: 0.01, beta: 1.5, dCutoff: 1.0 };
    this._angleFilters = [
      new OneEuroFilter(aOpts), new OneEuroFilter(aOpts),
      new OneEuroFilter(aOpts), new OneEuroFilter(aOpts)
    ];
    this._edgeFilters = [
      new OneEuroFilter(gOpts), new OneEuroFilter(gOpts),
      new OneEuroFilter(gOpts), new OneEuroFilter(gOpts)
    ];
    this._headingFilter = new OneEuroFilter(gOpts);
    this._centerFilters = [new OneEuroFilter(cOpts), new OneEuroFilter(cOpts)];
    this._filteredAngles = null;
    this._rawAngles = null;
    this._prevFilteredAngles = null;
    this._prevArucoSize = 0;
    this._prevRawCenter = null;
    this._smoothedMotionDelta = 0;

    // Scene init: require marker to be close, learn FOV, then lock.
    this._sceneInit = {
      enabled: false,
      startFrac: 0.40, learnFrac: 0.20, learnMs: 1200, minSamples: 10,
      ready: false, state: 'disabled', t0: null, approachFrac: 0, arucoVisible: false
    };

    // Motion blur: fade AR frame when camera moves fast
    this._motionBlur = {
      enabled: false,
      deadband: 0.003,   // pose motion below this = no blur
      moveLevel: 0.04,   // pose motion at/above this = max blur
      maxBlurPx: 4,      // peak blur radius in CSS pixels
      _ema: 0.4,         // smoothing factor for pose motion EMA
      _prevCenter: null,
      _poseMotion: 0
    };

    // Near/far clipping planes
    this._clipping = { near: 1, far: 10000 };

    this._config = options;

    // Rendering defaults (overridden by _applyConfig)
    this.outputRotation = 0;
    this.videoBackground = 'canvas'; // 'canvas' | 'none'
    this.renderFps = null;
    this._useMainWebGL = false;

    // Camera / video state
    this.video = null;
    this.videoReady = false;
    this.actualVideoWidth = 640;
    this.actualVideoHeight = 480;
    this._cameraStartTimer = null;
    this._lastCaptureRequest = null;
    this._wideAngle = null;

    // Pipeline components
    this.tracker = null;
    this.markerData = null;
    this.board = null;
    this.arProjection = null;

    // Debug graph + CSV logger
    this._debugGraph = new DebugGraph(300);
    this._debugGraph.addSeries('c0', [255, 255, 0, 200]);
    this._debugGraph.addSeries('c1', [0, 255, 255, 200]);
    this._debugGraph.addSeries('c2', [255, 0, 255, 200]);
    this._debugGraph.addSeries('c3', [0, 255, 0, 200]);
    this._debugGraph.addSeries('blob', [255, 140, 0, 220]);
    this._debugGraph.addSeries('fov', [180, 120, 255, 200]);
    this._debugLogger = new DebugLogger();

    // Graphics buffers
    this.arGraphics = null;
    this._debugGraphics = null;  // 2D overlay for debug info
    this._debugDraw2D = null;
    this._uiGraphics = null;     // 2D overlay for user UI (scene init indicator)
    this._bgGraphics = null;     // 2D buffer for camera background in WEBGL mode
    this._blurBuf = null;        // small 2D buffer for downscale blur (pre-allocated)

    // Frame state
    this.isTracking = false;
    this.errorMsg = null;
    this._view = null;
    this._began = false;
    this._lastTransform = null;
    this._fullscreenTapHandler = null;
    this._portraitGuard = null;
    this._debugKeyHandler = null;

    // Brief freeze to avoid blink when restarting tracker/camera
    this._freezeARUntilMs = 0;
    this._freezeARHoldMs = 450;
    this._cameraRestarting = false;

    this._onResize = () => {
      if (!this.autoResize) return;
      if (typeof this.p.resizeCanvas === 'function') {
        const { width, height } = this._getViewportSize();
        this.p.resizeCanvas(width, height);
      }
      this._applyCanvasCssRotation();
      if (!this._useMainWebGL) this._recreateGraphics();
      this._recreateDebugGraphics();
      this._recreateUiGraphics();
      this._recreateBgGraphics();
    };

    this._applyConfig(this._config, { restart: false });
  }

  // Updates view configuration at runtime.
  setViewConfig(partial = {}) {
    this._config = this._config || {};
    const prev = this._config.view || this._config.viewport || {};
    this._config = { ...this._config, view: { ...prev, ...partial } };
    this._applyConfig(this._config, { restart: false });
  }

  _nowMs() { return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now(); }

  // Returns viewport size (handles mobile address-bar quirks via visualViewport).
  _getViewportSize() {
    try {
      const vv = (typeof window !== 'undefined') ? window.visualViewport : null;
      const w = vv && isFinite(vv.width) ? Math.round(vv.width) : null;
      const h = vv && isFinite(vv.height) ? Math.round(vv.height) : null;
      if (w && h) return { width: w, height: h };
    } catch {}
    const w = (this.p && isFinite(this.p.windowWidth)) ? Math.round(this.p.windowWidth) : Math.round(window.innerWidth || 0);
    const h = (this.p && isFinite(this.p.windowHeight)) ? Math.round(this.p.windowHeight) : Math.round(window.innerHeight || 0);
    return { width: Math.max(1, w), height: Math.max(1, h) };
  }

  // Builds getUserMedia constraints from camera config.
  _buildVideoConstraints() {
    const cfg = this.cameraConfig || {};
    let capW = cfg.captureWidth || this.processWidth;
    let capH = cfg.captureHeight || this.processHeight;
    if (this.preferPortrait && capW > capH) {
      [capW, capH] = [capH, capW];
    }
    const capAspect = (capW > 0 && capH > 0) ? (capW / capH) : (9 / 16);
    this._lastCaptureRequest = { width: capW, height: capH };

    const videoConstraints = {
      facingMode: cfg.facingMode ?? { ideal: 'environment' },
      // Use max to prevent browsers from "helpfully" giving a larger stream than requested.
      width: (cfg.captureWidth ? { ideal: capW, max: capW } : { ideal: capW }),
      height: (cfg.captureHeight ? { ideal: capH, max: capH } : { ideal: capH }),
      ...(cfg.frameRate ? { frameRate: { ideal: cfg.frameRate, max: cfg.frameRate } } : {}),
      // Hint portrait aspect ratio when requested (helps avoid "landscape-only" capture on some phones).
      ...(this.preferPortrait ? { aspectRatio: { ideal: capAspect }, resizeMode: 'crop-and-scale' } : {})
    };
    if (cfg.deviceId) {
      videoConstraints.deviceId = { exact: cfg.deviceId };
    }
    if (cfg.zoom != null) {
      videoConstraints.advanced = [{ zoom: cfg.zoom }];
    }
    return videoConstraints;
  }

  _getCanvasEl() {
    return (this.p && (this.p.canvas || this.p._renderer?.canvas)) || document.querySelector('canvas');
  }

  // Applies CSS rotation to canvas element (for rotated camera output compensation).
  _applyCanvasCssRotation() {
    try {
      const el = this._getCanvasEl();
      if (!el || !el.style) return;

      const deg = ((Number(this.outputRotation) % 360) + 360) % 360;
      const rot = (deg === 90 || deg === 180 || deg === 270) ? deg : 0;

      el.style.position = 'fixed';
      el.style.left = '50%';
      el.style.top = '50%';
      el.style.transformOrigin = 'center center';
      el.style.display = 'block';

      // Use pixel sizes matching the p5 canvas, not 100vw/100vh (mobile address bar issues).
      const cw = (this.p && isFinite(this.p.width)) ? this.p.width : this._getViewportSize().width;
      const ch = (this.p && isFinite(this.p.height)) ? this.p.height : this._getViewportSize().height;
      if (rot === 90 || rot === 270) {
        // Swap CSS width/height when rotated.
        el.style.width = `${ch}px`;
        el.style.height = `${cw}px`;
      } else {
        el.style.width = `${cw}px`;
        el.style.height = `${ch}px`;
      }
      el.style.transform = `translate(-50%, -50%) rotate(${rot}deg)`;
    } catch {}
  }

  // Hides the raw HTML video element (camera feed is drawn to canvas instead).
  _syncVideoElementsForMode() {
    const v = this.video && this.video.elt ? this.video.elt : null;
    if (!v) return;
    try { v.classList.add('arp5-capture-video'); } catch {}
    try {
      try { this.video?.hide?.(); } catch {}
      v.style.setProperty('display', 'none', 'important');
      v.style.setProperty('visibility', 'hidden', 'important');
      v.style.setProperty('opacity', '0', 'important');
    } catch {}

  }

  // Applies full configuration (detection, view, camera, features).
  _applyConfig(options = {}, { restart = false } = {}) {
    const detectionConfig = options.detectionConfig || {};
    this.detectionConfig = detectionConfig;

    const viewCfg = options.view || options.viewport || {};
    this.cameraFit = viewCfg.cameraFit || options.cameraFit || 'contain'; // 'contain' | 'cover'
    this.viewZoom = (typeof viewCfg.zoom === 'number' ? viewCfg.zoom : (typeof options.viewZoom === 'number' ? options.viewZoom : 1)) || 1;
    const vbRaw =
      (viewCfg.videoBackground !== undefined ? viewCfg.videoBackground : undefined) ??
      (options.videoBackground !== undefined ? options.videoBackground : undefined) ??
      this.videoBackground ??
      'canvas';
    const vb = (vbRaw === false || vbRaw == null) ? 'none' : String(vbRaw);
    const vb2 = (vb === 'dom') ? 'canvas' : vb; // 'dom' is treated as 'canvas'
    this.videoBackground = (vb2 === 'canvas' || vb2 === 'none') ? vb2 : 'canvas';
    const rf = options.renderFps ?? viewCfg.renderFps ?? this.renderFps ?? null;
    this.renderFps = (typeof rf === 'number' && isFinite(rf) && rf > 0) ? Math.max(1, Math.min(120, rf)) : null;
    try { if (this.renderFps && this.p && typeof this.p.frameRate === 'function') this.p.frameRate(this.renderFps); } catch {}
    this.preferPortrait = viewCfg.preferPortrait ?? options.preferPortrait ?? false;
    this.portraitOnly = viewCfg.portraitOnly ?? options.portraitOnly ?? false;
    this.lockOrientation = viewCfg.lockOrientation || options.lockOrientation || null; // e.g. 'portrait'
    const outRot = viewCfg.outputRotation ?? options.outputRotation ?? 0;
    this.outputRotation = (typeof outRot === 'number' && isFinite(outRot)) ? outRot : 0;
    this._applyCanvasCssRotation();
    try { this._syncVideoElementsForMode(); } catch {}

    // Processing resolution (default 480×480)
    const cfgPW = detectionConfig.processWidth ?? options.processWidth ?? null;
    const cfgPH = detectionConfig.processHeight ?? options.processHeight ?? null;
    const pW = (typeof cfgPW === 'number' && isFinite(cfgPW) && cfgPW > 0) ? Math.round(cfgPW) : null;
    const pH = (typeof cfgPH === 'number' && isFinite(cfgPH) && cfgPH > 0) ? Math.round(cfgPH) : null;
    const p = (pW ?? pH ?? 480);
    this.processWidth = pW ?? p;
    this.processHeight = pH ?? p;

    // Camera capture (independent of processing resolution, default 720×720)
    const camCfg = detectionConfig.camera || options.camera || {};
    const capW = camCfg.captureWidth ?? camCfg.idealWidth ?? 720;
    const capH = camCfg.captureHeight ?? camCfg.idealHeight ?? 720;
    this.cameraConfig = {
      facingMode: camCfg.facingMode ?? { ideal: 'environment' },
      deviceId: camCfg.deviceId ?? null,
      captureWidth: (typeof capW === 'number' && isFinite(capW) && capW > 0) ? capW : 720,
      captureHeight: (typeof capH === 'number' && isFinite(capH) && capH > 0) ? capH : 720,
      frameRate: (typeof camCfg.frameRate === 'number' && isFinite(camCfg.frameRate) && camCfg.frameRate > 0)
        ? camCfg.frameRate : (this.renderFps || null),
      zoom: (typeof camCfg.zoom === 'number' && isFinite(camCfg.zoom)) ? camCfg.zoom : null
    };
    const preferWide =
      camCfg.preferWideAngle ??
      camCfg.preferWide ??
      camCfg.wideAngle ??
      false;
    const labelRegex =
      camCfg.wideLabelRegex ??
      camCfg.wideAngleLabelRegex ??
      '(ultra\\s*wide|ultrawide|0\\.5\\s*x|0,5\\s*x|wide\\s*angle|wide)';
    if (preferWide) {
      this._wideAngle = {
        enabled: true,
        tried: false,
        attempts: 0,
        maxAttempts: 6,
        retryMs: 800,
        timer: null,
        labelRegex
      };
    } else {
      // keep existing state if already enabled elsewhere, unless explicitly disabled
      if (this._wideAngle && this._wideAngle.timer) {
        try { clearTimeout(this._wideAngle.timer); } catch {}
      }
      this._wideAngle = null;
    }

    // Single-marker configuration
    this.singleMarkerId =
      (typeof detectionConfig.singleMarkerId === 'number' ? detectionConfig.singleMarkerId : null) ??
      (typeof options.singleMarkerId === 'number' ? options.singleMarkerId : null);

    const trackerCfg = detectionConfig.tracker || {};
    this._trackerTuning = {
      maxHammingDistance: trackerCfg.maxHammingDistance ?? 3,
      useVideoFrameCallback: trackerCfg.useVideoFrameCallback ?? true
    };

    // Near/far clipping (root-level config)
    const clipCfg = options.clipping || {};
    if (typeof clipCfg.near === 'number' && isFinite(clipCfg.near) && clipCfg.near > 0) this._clipping.near = clipCfg.near;
    if (typeof clipCfg.far === 'number' && isFinite(clipCfg.far) && clipCfg.far > 0) this._clipping.far = clipCfg.far;

    // Motion blur (root-level config)
    const mbCfg = options.motionBlur || {};
    if (this._motionBlur) {
      this._motionBlur.enabled = !!(mbCfg.enabled ?? this._motionBlur.enabled);
      if (typeof mbCfg.deadband === 'number' && isFinite(mbCfg.deadband)) this._motionBlur.deadband = Math.max(0, mbCfg.deadband);
      if (typeof mbCfg.moveLevel === 'number' && isFinite(mbCfg.moveLevel)) this._motionBlur.moveLevel = Math.max(0.001, mbCfg.moveLevel);
      if (typeof mbCfg.maxBlurPx === 'number' && isFinite(mbCfg.maxBlurPx)) this._motionBlur.maxBlurPx = Math.max(1, mbCfg.maxBlurPx);
    }

    // Blob fallback (optional, single-marker mode)
    const blobCfg = detectionConfig.blobFallback || detectionConfig.blob || {};
    if (this._blobFallback) {
      this._blobFallback.enabled = !!(blobCfg.enabled ?? blobCfg.enable ?? this._blobFallback.enabled);
      if (typeof blobCfg.radiusScale === 'number' && isFinite(blobCfg.radiusScale) && blobCfg.radiusScale > 0) {
        this._blobFallback.radiusScale = blobCfg.radiusScale;
      }
      if (typeof blobCfg.minArea === 'number' && isFinite(blobCfg.minArea) && blobCfg.minArea >= 0) {
        this._blobFallback.minArea = Math.max(0, Math.floor(blobCfg.minArea));
      }
      if (typeof blobCfg.maxAreaFrac === 'number' && isFinite(blobCfg.maxAreaFrac) && blobCfg.maxAreaFrac > 0) {
        this._blobFallback.maxAreaFrac = blobCfg.maxAreaFrac;
      }
      if (typeof blobCfg.maxHoldMs === 'number' && isFinite(blobCfg.maxHoldMs) && blobCfg.maxHoldMs >= 0) {
        this._blobFallback.maxHoldMs = blobCfg.maxHoldMs;
      }
    }

    // Detection timeout
    const dtCfg = detectionConfig.detectionTimeout || {};
    if (typeof dtCfg.hideAfterMs === 'number' && isFinite(dtCfg.hideAfterMs) && dtCfg.hideAfterMs >= 0) {
      this._detectionTimeout.hideAfterMs = dtCfg.hideAfterMs;
    }
    if (typeof dtCfg.minSizePx === 'number' && isFinite(dtCfg.minSizePx) && dtCfg.minSizePx >= 0) {
      this._detectionTimeout.minSizePx = dtCfg.minSizePx;
    }

    // Scene initialization (optional)
    const initCfg = detectionConfig.sceneInit || detectionConfig.initialization || detectionConfig.init || {};
    if (this._sceneInit) {
      this._sceneInit.enabled = !!(initCfg.enabled ?? this._sceneInit.enabled);
      if (typeof initCfg.startFrac === 'number' && isFinite(initCfg.startFrac) && initCfg.startFrac > 0) this._sceneInit.startFrac = initCfg.startFrac;
      if (typeof initCfg.learnFrac === 'number' && isFinite(initCfg.learnFrac) && initCfg.learnFrac > 0) this._sceneInit.learnFrac = initCfg.learnFrac;
      if (typeof initCfg.learnMs === 'number' && isFinite(initCfg.learnMs) && initCfg.learnMs >= 0) this._sceneInit.learnMs = initCfg.learnMs;
      if (typeof initCfg.minSamples === 'number' && isFinite(initCfg.minSamples) && initCfg.minSamples >= 0) this._sceneInit.minSamples = Math.max(0, Math.floor(initCfg.minSamples));

      if (!this._sceneInit.ready) {
        this._sceneInit.state = this._sceneInit.enabled ? 'waiting_marker' : 'disabled';
        this._sceneInit.t0 = null;
      }
    }

    // FOV update mode: when false (default), FOV locks after initial samples.
    // When true, FOV keeps slowly updating after lock (with deadband + cooldown).
    this._continuousFovUpdate = !!(options.continuousFovUpdate ?? this._continuousFovUpdate ?? false);
    if (this.arProjection && this.arProjection._focal) {
      this.arProjection._focal.continuousUpdate = this._continuousFovUpdate;
    }

    this.showDebug = options.showDebug ?? true;
    this.showVersion = options.showVersion ?? false;
    this.showAR = options.showAR ?? true;
    this.autoResize = options.autoResize ?? true;

    if (restart) this.restartTracking();
  }

  // Updates detection config and optionally restarts the tracker.
  setDetectionConfig(partial = {}, { restart = true } = {}) {
    this._config = this._config || {};
    const prev = this._config.detectionConfig || {};
    this._config = { ...this._config, detectionConfig: { ...prev, ...partial } };
    this._applyConfig(this._config, { restart });
  }

  // Restarts the marker tracker (preserves ARProjection / scene-init state).
  restartTracking() {
    const nowMs = this._nowMs();
    this._freezeARUntilMs = Math.max(this._freezeARUntilMs || 0, nowMs + (this._freezeARHoldMs || 0));

    try { this.tracker?.stop?.(); } catch {}
    this.tracker = null;
    this.markerData = null;
    this.board = null;
    this.isTracking = false;
    this.errorMsg = null;
    if (this._sceneInit && !this._sceneInit.ready) {
      this._sceneInit.state = this._sceneInit.enabled ? 'waiting_marker' : 'disabled';
      this._sceneInit.t0 = null;
    }
    if (this._blobFallback) {
      this._blobFallback.lastArucoQuad = null;
      this._blobFallback.lastArucoCenter = null;
      this._blobFallback.lastMarkerSize = null;
      this._blobFallback.lastArucoMs = 0;
      this._blobFallback.lastBlobPos = null;
      this._blobFallback.offset = null;
      this._blobFallback.lastBlobMs = 0;
      this._blobFallback.usingFallback = false;
      this._blobFallback.debug = null;
    }
    if (this._angleFilters) this._angleFilters.forEach(f => f.reset());
    if (this._edgeFilters) this._edgeFilters.forEach(f => f.reset());
    if (this._headingFilter) this._headingFilter.reset();
    if (this._centerFilters) this._centerFilters.forEach(f => f.reset());
    this._filteredAngles = null;
    this._rawAngles = null;
    this._prevFilteredAngles = null;
    this._prevArucoSize = 0;
    this._prevRawCenter = null;
    this._smoothedMotionDelta = 0;
    this._reconstructedQuad = null;
    if (this.videoReady) this._initTracker();
  }

  // Stops video capture and releases camera stream.
  _stopVideoCapture() {
    try { if (this._cameraStartTimer) clearTimeout(this._cameraStartTimer); } catch {}
    this._cameraStartTimer = null;

    try {
      if (this.video && this.video.elt && this.video.elt.srcObject) stopCamera(this.video.elt.srcObject);
    } catch {}
    try { this.video?.remove?.(); } catch {}

    this.video = null;
    this.videoReady = false;
    this._lastCaptureRequest = null;
    if (this._wideAngle && this._wideAngle.timer) {
      try { clearTimeout(this._wideAngle.timer); } catch {}
      this._wideAngle.timer = null;
    }
  }

  // Enables automatic wide-angle camera selection (best-effort, device-label based).
  enableWideAngleCameraAutoSelect(options = {}) {
    const labelRegex = options.labelRegex ?? options.wideLabelRegex ?? '(ultra\\s*wide|ultrawide|0\\.5\\s*x|0,5\\s*x|wide\\s*angle|wide)';
    const retryMs = Math.max(200, Number(options.retryMs ?? 800));
    const maxAttempts = Math.max(1, Number(options.maxAttempts ?? 6));
    if (this._wideAngle && this._wideAngle.timer) {
      try { clearTimeout(this._wideAngle.timer); } catch {}
    }
    this._wideAngle = {
      enabled: true,
      tried: false,
      attempts: 0,
      maxAttempts,
      retryMs,
      timer: null,
      labelRegex
    };
  }

  disableWideAngleCameraAutoSelect() {
    if (this._wideAngle && this._wideAngle.timer) {
      try { clearTimeout(this._wideAngle.timer); } catch {}
    }
    this._wideAngle = null;
  }

  async _trySelectWideAngleCameraOnce() {
    const st = this._wideAngle;
    if (!st || !st.enabled) return false;
    if (this.cameraConfig && this.cameraConfig.deviceId) {
      // User already pinned a camera; don't override.
      st.tried = true;
      return false;
    }

    const devices = await this.getVideoInputDevices();
    if (!devices || !devices.length) return false;
    const labels = devices.map(d => (d && typeof d.label === 'string') ? d.label : '').filter(Boolean);
    // Without labels we can't reliably pick a wide camera.
    if (!labels.length) return false;

    const re =
      (st.labelRegex instanceof RegExp) ? st.labelRegex :
      (typeof st.labelRegex === 'string') ? new RegExp(st.labelRegex, 'i') :
      null;
    if (!re) return false;

    const score = (label = '') => {
      const s = String(label).toLowerCase();
      let sc = 0;
      if (/front|user|selfie/.test(s)) sc -= 50;
      if (/back|rear|environment/.test(s)) sc += 2;
      if (/ultra/.test(s)) sc += 4;
      if (/0\.5|0,5|0\.6|0,6/.test(s)) sc += 4;
      if (/wide/.test(s)) sc += 2;
      if (/tele|zoom|2x|3x|5x/.test(s)) sc -= 2;
      return sc;
    };

    const candidates = devices
      .filter(d => d && d.deviceId && typeof d.label === 'string' && re.test(d.label))
      .map(d => ({ ...d, _score: score(d.label) }))
      .sort((a, b) => b._score - a._score);

    const best = candidates[0];
    if (!best || !best.deviceId) return false;

    st.tried = true;
    await this.setCameraDevice(best.deviceId);
    return true;
  }

  _scheduleWideAngleAttempt() {
    const st = this._wideAngle;
    if (!st || !st.enabled) return;
    if (st.tried) return;
    if (st.attempts >= st.maxAttempts) {
      st.tried = true;
      return;
    }
    st.attempts++;
    if (st.timer) {
      try { clearTimeout(st.timer); } catch {}
      st.timer = null;
    }
    st.timer = setTimeout(async () => {
      try {
        const ok = await this._trySelectWideAngleCameraOnce();
        if (!ok) this._scheduleWideAngleAttempt();
      } catch {
        this._scheduleWideAngleAttempt();
      }
    }, st.retryMs);
  }

  // Creates the video capture element and starts the camera stream.
  _startVideoCapture() {
    const videoConstraints = this._buildVideoConstraints();

    this.videoReady = false;
    this.video = this.p.createCapture({
      audio: false,
      video: videoConstraints
    }, () => {
      setTimeout(() => { // brief delay for videoWidth/videoHeight to populate
        if (this.video && this.video.elt && this.video.elt.videoWidth && this.video.elt.videoHeight) {
          this.actualVideoWidth = this.video.elt.videoWidth;
          this.actualVideoHeight = this.video.elt.videoHeight;
        }
        try {
          const v = this.video && this.video.elt ? this.video.elt : null;
          if (v) {
            v.controls = false;
            try { v.removeAttribute('controls'); } catch {}
            v.disablePictureInPicture = true;
            const pr = v.play?.();
            if (pr && typeof pr.catch === 'function') pr.catch(() => {});
          }
        } catch {}
        this.videoReady = true;
        this.errorMsg = null;
        this._initTracker();
        this._scheduleWideAngleAttempt();
      }, 200);
    });

    // iOS Safari: ensure inline autoplay of hidden capture element
    try {
      const v = this.video && this.video.elt ? this.video.elt : null;
      if (v) {
        v.setAttribute('playsinline', '');
        v.setAttribute('webkit-playsinline', '');
        v.setAttribute('autoplay', '');
        v.setAttribute('muted', '');
        v.playsInline = true;
        v.muted = true;
        v.autoplay = true;
        const p = v.play?.();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      }
    } catch {}
    // Sync capture visibility/parenting with configured mode.
    try { this._syncVideoElementsForMode(); } catch {}

    // Timeout: surface error if camera never starts
    try { if (this._cameraStartTimer) clearTimeout(this._cameraStartTimer); } catch {}
    this._cameraStartTimer = setTimeout(() => {
      if (!this.videoReady) {
        const v = this.video && this.video.elt ? this.video.elt : null;
        const hasStream = !!(v && v.srcObject);
        const hasDims = !!(v && v.videoWidth && v.videoHeight);
        if (!hasStream || !hasDims) {
          this.errorMsg = this.errorMsg || 'Camera did not start. On mobile, ensure HTTPS + permission, then reload.';
        }
      }
    }, 4000);
  }

  // Swaps the camera stream in-place on the existing <video> element (avoids visible freeze).
  async _restartVideoStreamInPlace({ startTracker = true } = {}) {
    const v = this.video && this.video.elt ? this.video.elt : null;
    const md = (typeof navigator !== 'undefined') ? navigator.mediaDevices : null;
    if (!v || !md || typeof md.getUserMedia !== 'function') return false;

    const videoConstraints = this._buildVideoConstraints();
    const oldStream = v.srcObject;

    try {
      this._cameraRestarting = true;
      const newStream = await md.getUserMedia({ audio: false, video: videoConstraints });
      v.srcObject = newStream;

      try { // iOS inline playback flags
        v.setAttribute('playsinline', '');
        v.setAttribute('webkit-playsinline', '');
        v.setAttribute('autoplay', '');
        v.setAttribute('muted', '');
        v.playsInline = true;
        v.muted = true;
        v.autoplay = true;
      } catch {}

      await new Promise((resolve) => { // wait for videoWidth/videoHeight
        let done = false;
        const finish = () => { if (done) return; done = true; resolve(); };
        const t = setTimeout(finish, 800);
        try {
          v.onloadedmetadata = () => { try { clearTimeout(t); } catch {} finish(); };
        } catch {
          try { clearTimeout(t); } catch {}
          finish();
        }
      });

      try {
        const p = v.play?.();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch {}

      if (v.videoWidth && v.videoHeight) {
        this.actualVideoWidth = v.videoWidth;
        this.actualVideoHeight = v.videoHeight;
      }
      this.videoReady = true;
      this.errorMsg = null;

      if (startTracker) {
        try { this.tracker?.stop?.(); } catch {}
        this.tracker = null;
        this.markerData = null;
        this.board = null;
        this.isTracking = false;
        this._initTracker();
      }

      try { if (oldStream) stopCamera(oldStream); } catch {}
      if (startTracker) {
        this._scheduleWideAngleAttempt();
      }
      return true;
    } catch (err) {
      this.errorMsg = err?.message || String(err);
      try {
        if (oldStream && v.srcObject !== oldStream) v.srcObject = oldStream;
      } catch {}
      return false;
    } finally {
      this._cameraRestarting = false;
    }
  }

  // Restarts camera (soft swap preferred, full restart as fallback).
  restartCamera() {
    const nowMs = this._nowMs();
    this._freezeARUntilMs = Math.max(this._freezeARUntilMs || 0, nowMs + (this._freezeARHoldMs || 0));

    try { this.tracker?.stop?.(); } catch {}
    this.tracker = null;
    this.markerData = null;
    this.board = null;
    this.isTracking = false;
    this.errorMsg = null;
    if (this._sceneInit && !this._sceneInit.ready) {
      this._sceneInit.state = this._sceneInit.enabled ? 'waiting_marker' : 'disabled';
      this._sceneInit.t0 = null;
    }
    if (this._blobFallback) {
      this._blobFallback.lastArucoQuad = null;
      this._blobFallback.lastArucoCenter = null;
      this._blobFallback.lastMarkerSize = null;
      this._blobFallback.lastArucoMs = 0;
      this._blobFallback.lastBlobPos = null;
      this._blobFallback.offset = null;
      this._blobFallback.lastBlobMs = 0;
      this._blobFallback.usingFallback = false;
      this._blobFallback.debug = null;
    }
    if (this._angleFilters) this._angleFilters.forEach(f => f.reset());
    if (this._edgeFilters) this._edgeFilters.forEach(f => f.reset());
    if (this._headingFilter) this._headingFilter.reset();
    if (this._centerFilters) this._centerFilters.forEach(f => f.reset());
    this._filteredAngles = null;
    this._rawAngles = null;
    this._prevFilteredAngles = null;
    this._prevArucoSize = 0;
    this._prevRawCenter = null;
    this._smoothedMotionDelta = 0;
    this._reconstructedQuad = null;

    if (this.video && this.video.elt && !this._cameraRestarting) {
      this._restartVideoStreamInPlace().then((ok) => {
        if (!ok) {
          this._stopVideoCapture();
          this._startVideoCapture();
        }
      });
      return;
    }

    this._stopVideoCapture();
    this._startVideoCapture();
  }

  async getVideoInputDevices() {
    try {
      const md = (typeof navigator !== 'undefined') ? navigator.mediaDevices : null;
      if (!md || typeof md.enumerateDevices !== 'function') return [];
      const devices = await md.enumerateDevices();
      return (devices || [])
        .filter(d => d && d.kind === 'videoinput')
        .map(d => ({ deviceId: d.deviceId, label: d.label, groupId: d.groupId }));
    } catch {
      return [];
    }
  }

  async setCameraDevice(deviceId) {
    this.cameraConfig = { ...(this.cameraConfig || {}), deviceId: deviceId || null };
    this.restartCamera();
  }

  async setCameraByLabel(labelRegex) {
    const re =
      (labelRegex instanceof RegExp) ? labelRegex :
      (typeof labelRegex === 'string') ? new RegExp(labelRegex, 'i') :
      null;
    if (!re) return false;

    const devices = await this.getVideoInputDevices();
    if (!devices.length) return false;
    const match = devices.find(d => d && typeof d.label === 'string' && re.test(d.label));
    if (!match || !match.deviceId) return false;
    await this.setCameraDevice(match.deviceId);
    return true;
  }

  // Initializes the session: creates graphics buffers, starts camera, registers event handlers.
  init() {
    this._useMainWebGL = !!(this.p && this.p._renderer && this.p._renderer.GL);
    this._applyCanvasCssRotation();
    if (!this._useMainWebGL) this._recreateGraphics();
    this._recreateDebugGraphics();
    this._recreateUiGraphics();
    this._recreateBgGraphics();
    try { if (this.renderFps && this.p && typeof this.p.frameRate === 'function') this.p.frameRate(this.renderFps); } catch {}

    if (this.portraitOnly) {
      this._enablePortraitOnlyGuard();
    }

    // Warn if not HTTPS (camera requires secure context on mobile)
    try {
      const host = (typeof window !== 'undefined' && window.location) ? window.location.hostname : '';
      if (typeof window !== 'undefined' && !window.isSecureContext && host && host !== 'localhost' && host !== '127.0.0.1') {
        this.errorMsg = this.errorMsg || 'Camera blocked: use HTTPS (or localhost) on mobile.';
      }
    } catch {}

    this._startVideoCapture();

    if (this.autoResize) window.addEventListener('resize', this._onResize);
    try { // visualViewport for correct mobile sizing
      if (window.visualViewport) {
        window.visualViewport.addEventListener('resize', this._onResize, { passive: true });
        window.visualViewport.addEventListener('scroll', this._onResize, { passive: true });
      }
    } catch {}

    if (this.showDebug) this._enableDebugKeys();

    // Auto-enable fullscreen on tap (mobile) if configured
    if (this._config.fullscreenOnTap) {
      const IS_MOBILE = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
      if (IS_MOBILE) this.enableFullscreenOnTap({ once: false });
    }

    return this;
  }

  // Tears down the session: removes event handlers, stops camera, frees buffers.
  destroy() {
    if (this.autoResize) window.removeEventListener('resize', this._onResize);
    try {
      if (window.visualViewport) {
        window.visualViewport.removeEventListener('resize', this._onResize);
        window.visualViewport.removeEventListener('scroll', this._onResize);
      }
    } catch {}
    this._disableDebugKeys();
    this.disableFullscreenOnTap();
    this._disablePortraitOnlyGuard();
    if (this.tracker) this.tracker.stop?.();
    this._stopVideoCapture();
    try { this._debugGraphics?.remove?.(); } catch {}
    try { this._uiGraphics?.remove?.(); } catch {}
    try { this._bgGraphics?.remove?.(); } catch {}
    try { this._blurBuf?.remove?.(); } catch {}
  }

  // Enables fullscreen entry on next user gesture (required by mobile browsers).
  enableFullscreenOnTap({ once = true } = {}) {
    if (this._fullscreenTapHandler) return;
    const handler = () => {
      const ok = this.requestFullscreen();
      if (!ok && !this.errorMsg) {
        this.errorMsg = 'Fullscreen not available on this browser/device.';
      }
      if (this.lockOrientation === 'portrait' || this.portraitOnly) {
        this.lockToPortrait();
      }
      try { window.scrollTo(0, 1); } catch {}
      if (once) this.disableFullscreenOnTap();
    };
    this._fullscreenTapHandler = handler;
    window.addEventListener('pointerdown', handler, { passive: true });
    window.addEventListener('touchend', handler, { passive: true });
    window.addEventListener('click', handler, { passive: true });
  }

  disableFullscreenOnTap() {
    const handler = this._fullscreenTapHandler;
    if (!handler) return;
    window.removeEventListener('pointerdown', handler);
    window.removeEventListener('touchend', handler);
    window.removeEventListener('click', handler);
    this._fullscreenTapHandler = null;
  }

  _enableDebugKeys() {
    if (this._debugKeyHandler) return;
    this._debugKeyHandler = (e) => {
      const k = (e && e.key) ? e.key : '';
      if (k === 'd' || k === 'D') this.showDebug = !this.showDebug;
      if (k === 'v' || k === 'V') {
        this.videoBackground = (this.videoBackground === 'none') ? 'canvas' : 'none';
      }
      if (k === 'l' || k === 'L') {
        if (this._debugLogger.recording) {
          this._debugLogger.stop();
          this._debugLogger.download();
        } else {
          this._debugLogger.start();
        }
      }
    };
    window.addEventListener('keydown', this._debugKeyHandler);
  }

  _disableDebugKeys() {
    if (!this._debugKeyHandler) return;
    window.removeEventListener('keydown', this._debugKeyHandler);
    this._debugKeyHandler = null;
  }

  // Requests fullscreen (must be called from a user gesture on mobile).
  requestFullscreen() {
    try {
      if (this.p && typeof this.p.fullscreen === 'function') {
        if (!this.p.fullscreen()) this.p.fullscreen(true);
        return true;
      }
    } catch {}

    try {
      const el =
        (this.p && (this.p.canvas || this.p._renderer?.canvas)) ||
        document.querySelector('canvas') ||
        document.documentElement;
      const req = el.requestFullscreen || el.webkitRequestFullscreen;
      if (typeof req === 'function') {
        req.call(el);
        return true;
      }
    } catch {}

    return false;
  }

  // Locks device orientation to portrait (requires user gesture / fullscreen).
  lockToPortrait() {
    try {
      const o = screen && screen.orientation;
      if (o && typeof o.lock === 'function') {
        const p = o.lock('portrait');
        if (p && typeof p.catch === 'function') p.catch(() => {});
        return true;
      }
    } catch {}
    return false;
  }

  _enablePortraitOnlyGuard() {
    if (this._portraitGuard) return;
    try {
      const overlay = document.createElement('div');
      overlay.style.position = 'fixed';
      overlay.style.inset = '0';
      overlay.style.display = 'none';
      overlay.style.alignItems = 'center';
      overlay.style.justifyContent = 'center';
      overlay.style.background = 'rgba(0,0,0,0.92)';
      overlay.style.color = '#fff';
      overlay.style.fontFamily = 'system-ui, -apple-system, Segoe UI, Roboto, Arial, sans-serif';
      overlay.style.fontSize = '18px';
      overlay.style.textAlign = 'center';
      overlay.style.padding = '24px';
      overlay.style.zIndex = '999999';
      overlay.innerHTML = '<div><div style="font-size:22px; font-weight:700; margin-bottom:10px;">Portrait only</div><div>Please rotate your device back to portrait.</div></div>';
      document.body.appendChild(overlay);

      const mql = window.matchMedia ? window.matchMedia('(orientation: portrait)') : null;
      const update = () => {
        const isPortrait = mql ? mql.matches : (window.innerHeight >= window.innerWidth);
        overlay.style.display = isPortrait ? 'none' : 'flex';
      };
      const onChange = () => update();
      if (mql && typeof mql.addEventListener === 'function') mql.addEventListener('change', onChange);
      else if (mql && typeof mql.addListener === 'function') mql.addListener(onChange);
      window.addEventListener('resize', onChange, { passive: true });

      this._portraitGuard = { overlayEl: overlay, mql, onChange };
      update();
    } catch {
      // best-effort only
    }
  }

  _disablePortraitOnlyGuard() {
    const g = this._portraitGuard;
    if (!g) return;
    try {
      const { overlayEl, mql, onChange } = g;
      window.removeEventListener('resize', onChange);
      if (mql && typeof mql.removeEventListener === 'function') mql.removeEventListener('change', onChange);
      else if (mql && typeof mql.removeListener === 'function') mql.removeListener(onChange);
      if (overlayEl && overlayEl.parentNode) overlayEl.parentNode.removeChild(overlayEl);
    } catch {}
    this._portraitGuard = null;
  }

  // Recreates the WEBGL AR graphics buffer (used when main canvas is 2D).
  _recreateGraphics() {
    try { this.arGraphics?.remove(); } catch {}
    this.arGraphics = this.p.createGraphics(this.p.width, this.p.height, this.p.WEBGL);
    this.arGraphics.noStroke();
  }

  // Creates or resizes a 2D compositing buffer at pixelDensity(1) to avoid
  // NPOT texture errors on WebGL 1 devices with high DPR (e.g. Pixel 5).
  _recreate2DBuffer(currentBuf) {
    try {
      if (currentBuf) {
        if (currentBuf.width === this.p.width && currentBuf.height === this.p.height) return currentBuf;
        try { currentBuf.remove(); } catch {}
      }
      const buf = this.p.createGraphics(this.p.width, this.p.height);
      try { buf.pixelDensity(1); } catch {}
      buf.clear();
      return buf;
    } catch { return null; }
  }

  _recreateDebugGraphics() {
    this._debugGraphics = this._recreate2DBuffer(this._debugGraphics);
    this._debugDraw2D = this._debugGraphics ? new DebugDraw(this._debugGraphics) : null;
  }

  _recreateUiGraphics() {
    this._uiGraphics = this._recreate2DBuffer(this._uiGraphics);
  }

  _recreateBgGraphics() {
    this._bgGraphics = this._recreate2DBuffer(this._bgGraphics);
  }

  // Draws the scene initialization indicator.
  // Stage 1 (waiting/move_closer): rectangle outline scaling with distance inside a dashed target rect.
  // Stage 2 (calibrating): filling circle that grows as FOV is learned.
  _drawSceneInitIndicatorTo(p2d, nowMs) {
    const si = this._sceneInit;
    if (!si || !si.enabled || si.ready) return false;
    const state = si.state || 'waiting_marker';
    if (state === 'disabled' || state === 'ready') return false;

    const w = p2d.width || 0;
    const h = p2d.height || 0;
    if (w <= 0 || h <= 0) return false;

    const cx = w * 0.5;
    const cy = h * 0.5;
    const minDim = Math.max(1, Math.min(w, h));
    const t = (typeof nowMs === 'number' && isFinite(nowMs)) ? nowMs : this._nowMs();

    p2d.push();

    if (state === 'calibrating') {
      // --- Stage 2: filling circle for FOV learning ---
      const R = Math.max(14, minDim * 0.035);
      let prog = 0;
      if (si.t0 != null && si.learnMs > 0) {
        prog = Math.max(0, Math.min(1, (t - si.t0) / si.learnMs));
      }

      const sw = Math.max(3, R * 0.14);
      const startAngle = -Math.PI / 2;

      p2d.noFill();
      p2d.stroke(255, 255, 255, 70);
      p2d.strokeWeight(sw);
      p2d.arc(cx, cy, R * 2.0, R * 2.0, startAngle, startAngle + Math.PI * 2);

      p2d.stroke(255, 255, 255, 220);
      p2d.arc(cx, cy, R * 2.0, R * 2.0, startAngle, startAngle + prog * Math.PI * 2);
    } else {
      // --- Stage 1: distance rectangle inside dashed target ---
      const sf = (typeof si.startFrac === 'number' && isFinite(si.startFrac) && si.startFrac > 0) ? si.startFrac : 0.4;
      const frac = si.arucoVisible ? Math.max(0, Math.min(1, (si.approachFrac || 0) / sf)) : 0;

      const targetSize = Math.max(20, minDim * 0.18);
      const sw = Math.max(2, minDim * 0.003);
      const dashLen = Math.max(4, targetSize * 0.08);
      const gapLen = Math.max(3, targetSize * 0.06);

      // Outer dashed target rectangle
      p2d.noFill();
      p2d.stroke(255, 255, 255, 90);
      p2d.strokeWeight(sw);
      p2d.drawingContext.setLineDash([dashLen, gapLen]);
      p2d.rect(cx - targetSize, cy - targetSize, targetSize * 2, targetSize * 2);
      p2d.drawingContext.setLineDash([]);

      // Inner rectangle scaling with distance
      const innerSize = Math.max(4, targetSize * frac);
      const pulse = si.arucoVisible ? 0 : 0.5 + 0.5 * Math.sin(t * 0.003);
      const alpha = si.arucoVisible ? 180 + 40 * frac : 60 + 80 * pulse;

      p2d.noFill();
      p2d.stroke(255, 255, 255, alpha);
      p2d.strokeWeight(Math.max(2, sw * 1.2));
      p2d.rect(cx - innerSize, cy - innerSize, innerSize * 2, innerSize * 2);
    }

    p2d.pop();

    return true;
  }

  // Composites a 2D p5.Graphics buffer over the WEBGL main canvas (ortho projection, no depth).
  _composite2DOverWebGL(pg) {
    const p = this.p;
    if (!pg || !p || !p._renderer || !p._renderer.GL) return;
    const hw = p.width * 0.5, hh = p.height * 0.5;
    const hasHint = typeof p.hint === 'function';
    p.push();
    if (hasHint) p.hint(p.DISABLE_DEPTH_TEST);
    p.noLights();
    p.resetMatrix();
    p.ortho(-hw, hw, hh, -hh, -1000, 1000);
    p.translate(-hw, -hh, 0);
    p.image(pg, 0, p.height, p.width, -p.height); // flip Y for WEBGL texture
    if (hasHint) p.hint(p.ENABLE_DEPTH_TEST);
    p.pop();
  }

  // Draws all debug overlays (markers, board, blob, status, AR projection) onto a 2D buffer.
  _drawDebugOverlay2D(p2d, view) {
    if (!p2d || !view) return;
    const { scaleX, scaleY, offsetX, offsetY, trackerSize } = view;
    const dd = this._debugDraw2D && (p2d === this._debugGraphics) ? this._debugDraw2D : new DebugDraw(p2d);
    p2d.push();
    p2d.translate(offsetX, offsetY);
    dd.drawAll({
      markerData: this.markerData,
      board: this.board,
      scale: { x: scaleX, y: scaleY },
      blobDebug: this._blobFallback ? this._blobFallback.debug : null,
      angleDebug: (this._filteredAngles && this.board && this.board.boardCorners)
        ? { corners: this.board.boardCorners, raw: this._rawAngles, filtered: this._filteredAngles, reconstructed: this._reconstructedQuad }
        : null
    });
    p2d.pop();

    const transform = this._lastTransform || (this.arProjection ? this.arProjection.getTransform() : null);
    dd.drawARProjectionOverlay(transform, { show: true });

    const procSize = this.tracker ? this.tracker.getCanvasSize() : trackerSize || { width: this.processWidth, height: this.processHeight };
    const margin = 10;
    dd.drawStatusPanel({
      x: Math.max(0, p2d.width - margin),
      y: margin,
      fps: (typeof this.p?.frameRate === 'function') ? this.p.frameRate() : null,
      isTracking: this.isTracking,
      errorMsg: this.errorMsg,
      markerData: this.markerData,
      board: this.board,
      videoSize: { width: this.actualVideoWidth, height: this.actualVideoHeight },
      captureRequest: this._lastCaptureRequest,
      processSize: procSize,
      sceneInit: this._sceneInit ? { enabled: this._sceneInit.enabled, state: this._sceneInit.state, ready: this._sceneInit.ready } : null,
      showAR: this.showAR
    });

    if (this.errorMsg) {
      p2d.fill(255, 100, 100);
      p2d.textSize(16);
      p2d.textAlign(p2d.CENTER, p2d.CENTER);
      p2d.text('Error: ' + this.errorMsg, p2d.width / 2, p2d.height / 2);
    }

    // Debug graph (bottom-left)
    if (this._debugGraph) {
      const gw = Math.min(320, p2d.width * 0.4);
      const gh = Math.min(160, p2d.height * 0.25);
      this._debugGraph.draw(p2d, 10, p2d.height - gh - 10, gw, gh);
    }

    if (this._debugLogger && this._debugLogger.recording) {
      p2d.push();
      p2d.noStroke();
      p2d.fill(255, 40, 40, 220);
      p2d.ellipse(24, p2d.height - 24, 12, 12);
      p2d.fill(255, 255, 255, 200);
      p2d.textSize(10);
      p2d.textAlign(p2d.LEFT, p2d.CENTER);
      p2d.text('REC ' + this._debugLogger.sampleCount, 34, p2d.height - 24);
      p2d.pop();
    }
  }

  // Pushes raw corner + blob data into the debug graph and CSV logger.
  _pushDebugSample(nowMs, markers) {
    const bf = this._blobFallback;
    const blobPos = bf ? bf.lastBlobPos : null;

    let rawCorners = null;
    if (this.board && markers) {
      const targetId = this.board.markerId;
      const m = (targetId != null)
        ? markers.find(mk => mk.id === targetId)
        : markers[0];
      if (m && m.corners && m.corners.length === 4) rawCorners = m.corners;
    }

    const row = { t: nowMs };
    if (rawCorners) {
      for (let i = 0; i < 4; i++) {
        const c = rawCorners[i];
        if (c && isFinite(c.x) && isFinite(c.y)) {
          this._debugGraph.push('c' + i, nowMs, c.x, c.y);
          row['c' + i + '_x'] = c.x;
          row['c' + i + '_y'] = c.y;
        }
      }
      const size = _quadMarkerSize(rawCorners);
      if (isFinite(size)) row['aruco_size'] = size;
    }
    if (blobPos && isFinite(blobPos.x) && isFinite(blobPos.y)) {
      this._debugGraph.push('blob', nowMs, blobPos.x, blobPos.y);
      row['blob_x'] = blobPos.x;
      row['blob_y'] = blobPos.y;
    }

    const foc = this.arProjection && this.arProjection._focal;
    if (foc && foc.value != null && isFinite(foc.value)) {
      const fovDeg = 2 * Math.atan(1 / (2 * foc.value / (this.p.height || 1))) * (180 / Math.PI);
      this._debugGraph.push('fov', nowMs, fovDeg, foc.value);
      row['fov_deg'] = fovDeg;
      row['focal_px'] = foc.value;
      row['fov_locked'] = foc.locked ? 1 : 0;
    }

    // Quad geometry: filter angles first, then use angle-change rate to gate
    // how responsive the edge/heading/center filters are.
    // Smoothing scales with marker size: small markers → heavier filtering.
    const rawAngles = rawCorners ? _quadAngles(rawCorners) : null;
    const rawGeom = rawCorners ? _quadGeometry(rawCorners) : null;
    const arucoSize = rawCorners ? (_quadMarkerSize(rawCorners) || 100) : 100;
    const REF_SIZE = 120;
    const sizeFactor = Math.min(3, Math.max(0.3, arucoSize / REF_SIZE));

    if (rawAngles && rawGeom) {
      this._rawAngles = rawAngles;
      const tSec = nowMs * 0.001;

      // 1) Filter angles — smaller marker → lower cutoff → heavier smoothing
      for (let i = 0; i < 4; i++) this._angleFilters[i].minCutoff = 0.3 * sizeFactor;
      const fAngles = new Array(4);
      let sum = 0;
      for (let i = 0; i < 4; i++) {
        fAngles[i] = this._angleFilters[i].filter(rawAngles[i], tSec);
        sum += fAngles[i];
      }
      if (sum > 0) {
        const scale = (2 * Math.PI) / sum;
        for (let i = 0; i < 4; i++) fAngles[i] *= scale;
      }

      // 2) Measure motion: combine angle, size, and position changes.
      //    All are scaled to degree-like units so they combine naturally.
      const DEG = 180 / Math.PI;
      let angleDelta = 0;
      const prev = this._prevFilteredAngles;
      if (prev) {
        for (let i = 0; i < 4; i++) angleDelta += Math.abs(rawAngles[i] - prev[i]) * DEG;
      }
      this._prevFilteredAngles = rawAngles.slice();
      this._filteredAngles = fAngles;

      // Size change: ~2% ≈ 1° equivalent.
      let sizeDelta = 0;
      if (this._prevArucoSize > 0) {
        sizeDelta = Math.abs(arucoSize - this._prevArucoSize) / this._prevArucoSize * 50;
      }
      this._prevArucoSize = arucoSize;

      // Position change: pixel displacement relative to marker size → degree-like.
      // 1px shift on a 100px marker ≈ 1% ≈ 0.5° equivalent.
      let posDelta = 0;
      if (this._prevRawCenter) {
        const dx = rawGeom.cx - this._prevRawCenter.x;
        const dy = rawGeom.cy - this._prevRawCenter.y;
        posDelta = Math.hypot(dx, dy) / arucoSize * 50;
      }
      this._prevRawCenter = { x: rawGeom.cx, y: rawGeom.cy };

      const motionDelta = angleDelta + sizeDelta + posDelta;
      const alpha = motionDelta > this._smoothedMotionDelta ? 0.35 : 0.05;
      this._smoothedMotionDelta = (1 - alpha) * this._smoothedMotionDelta + alpha * motionDelta;
      const smoothDelta = this._smoothedMotionDelta;

      // 3) Map smoothed motion → adaptive minCutoff for SHAPE filters
      //    (angles, edges, heading). These control perspective stability.
      //    Center gets a fixed high cutoff so position always tracks tightly.
      const STATIC_CUTOFF = 0.20 * sizeFactor;
      const MOVING_CUTOFF = 15.0 * sizeFactor;
      const NOISE_FLOOR = 3.0 / sizeFactor;
      const RAMP_DEG = 8.0;
      const t01 = Math.min(1, Math.max(0, (smoothDelta - NOISE_FLOOR) / RAMP_DEG));
      const shapeCutoff = STATIC_CUTOFF + t01 * (MOVING_CUTOFF - STATIC_CUTOFF);

      for (let i = 0; i < 4; i++) this._edgeFilters[i].minCutoff = shapeCutoff;
      this._headingFilter.minCutoff = shapeCutoff;
      // Center always responsive: light smoothing to suppress sub-pixel noise,
      // but fast enough to track any marker movement without visible lag.
      const centerCutoff = 1.5 * sizeFactor;
      this._centerFilters[0].minCutoff = centerCutoff;
      this._centerFilters[1].minCutoff = centerCutoff;

      // 4) Filter geometry with the adaptive cutoff
      const fLengths = new Array(4);
      for (let i = 0; i < 4; i++) {
        fLengths[i] = this._edgeFilters[i].filter(rawGeom.lengths[i], tSec);
      }
      const fHeading = this._headingFilter.filterAngle(rawGeom.heading, tSec);
      const fCx = this._centerFilters[0].filter(rawGeom.cx, tSec);
      const fCy = this._centerFilters[1].filter(rawGeom.cy, tSec);

      this._reconstructedQuad = _reconstructQuad(fAngles, fLengths, fHeading, rawGeom.sign, fCx, fCy);

      for (let i = 0; i < 4; i++) {
        row['a' + i + '_raw'] = rawAngles[i] * DEG;
        row['a' + i + '_filt'] = fAngles[i] * DEG;
        row['L' + i + '_raw'] = rawGeom.lengths[i];
        row['L' + i + '_filt'] = fLengths[i];
      }
      row['heading_raw'] = rawGeom.heading * DEG;
      row['heading_filt'] = fHeading * DEG;
      row['cx_raw'] = rawGeom.cx;
      row['cy_raw'] = rawGeom.cy;
      row['cx_filt'] = fCx;
      row['cy_filt'] = fCy;
      row['angleDelta_deg'] = angleDelta;
      row['sizeDelta'] = sizeDelta;
      row['posDelta'] = posDelta;
      row['motionDelta'] = motionDelta;
      row['smoothDelta'] = smoothDelta;
      row['shapeCutoff'] = shapeCutoff;
      row['centerCutoff'] = centerCutoff;
      row['sizeFactor'] = sizeFactor;

      const rq = this._reconstructedQuad;
      if (rq) {
        for (let i = 0; i < 4; i++) {
          row['rq' + i + '_x'] = rq[i].x;
          row['rq' + i + '_y'] = rq[i].y;
        }
      }
      if (rawCorners) {
        for (let i = 0; i < 4; i++) {
          row['rc' + i + '_x'] = rawCorners[i].x;
          row['rc' + i + '_y'] = rawCorners[i].y;
        }
      }
    } else {
      this._rawAngles = null;
      this._filteredAngles = null;
      this._reconstructedQuad = null;
    }

    this._debugLogger.push(row);
  }

  // Creates the MarkerTracker + board, wires up the detection callback.
  _initTracker() {
    if (this.tracker) return;
    try {
      const dc = this.detectionConfig || {};
      const singleMode = dc.singleMarker !== false;
      const singleId = (typeof dc.singleMarkerId === 'number') ? dc.singleMarkerId : 60;

      // singleMarker: true  → custom dictionary with just that ID (fast, no false positives)
      // singleMarker: false → full 4x4_50 dictionary (IDs 0–49), board accepts any marker
      const MARKER_IDS = singleMode ? [singleId] : null;

      this.board = new SingleMarkerBoard({ markerId: singleMode ? singleId : null });
      if (!this.arProjection) {
        this.arProjection = new ARProjection();
      }
      if (this.arProjection._focal) {
        this.arProjection._focal.continuousUpdate = !!this._continuousFovUpdate;
      }

      const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);

      this.tracker = new MarkerTracker({
        markerIds: MARKER_IDS,
        processWidth: this.processWidth,
        processHeight: this.processHeight,
        mirror: !isMobile,
        maxHammingDistance: this._trackerTuning.maxHammingDistance,
        useVideoFrameCallback: this._trackerTuning.useVideoFrameCallback,
        onMarkersDetected: (markers, imageData) => {
          const nowMs = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
          this.markerData = { markers, count: markers.length };
          if (this.board && markers) {
            this.board.update(markers);
          }

          // Track last time a real ArUco of sufficient size was detected
          const dt = this._detectionTimeout;
          if (this.board && this.board.visibleMarkerCount === 1) {
            const sz = _quadMarkerSize(this.board.boardCorners) || 0;
            if (sz >= dt.minSizePx) {
              dt.lastSeenMs = nowMs;
            }
          }

          // Feed debug graph + logger with RAW data
          this._pushDebugSample(nowMs, markers);

          this._blobFallbackTick(imageData, nowMs);
          // imageData (3.7MB) goes out of scope here and can be GC'd immediately.

          // Update scene-init progress for the user-facing indicator.
          const si = this._sceneInit;
          if (si && si.enabled) {
            const procSize = (this.tracker && typeof this.tracker.getCanvasSize === 'function')
              ? this.tracker.getCanvasSize()
              : { width: this.processWidth, height: this.processHeight };
            const minDim = Math.max(1, Math.min(procSize.width || 1, procSize.height || 1));
            const arucoVisible = !!(this.board && this.board.visibleMarkerCount === 1 && this.board.boardCorners && this.board.boardCorners.length === 4);
            let frac = 0;
            if (arucoVisible) {
              const ms = _quadMarkerSize(this.board.boardCorners) || 0;
              frac = ms / minDim;
              if (!isFinite(frac) || frac < 0) frac = 0;
            }
            si.approachFrac = Math.max(0, Math.min(1, frac));
            si.arucoVisible = arucoVisible;
          }
        }
      });

      this.tracker.start(this.video.elt);
      this.isTracking = true;
      this.errorMsg = null;
    } catch (err) {
      this.errorMsg = err?.message || String(err);
      this.isTracking = false;
    }
  }

  // Updates blob fallback tracking: detect distinctive feature near marker,
  // translate quad if ArUco is lost.
  // imageData is in pre-mirror orientation; marker corners are already mirrored.
  // We un-mirror before searching, then re-mirror the results.
  _blobFallbackTick(imageData, nowMs) {
    const bf = this._blobFallback;
    if (!bf) return;
    bf.usingFallback = false;

    if (!bf.enabled) return;
    if (!this.board || typeof this.board.markerId !== 'number') return;
    if (!imageData) return;

    const iw = imageData.width;
    const mirrored = !!(this.tracker && this.tracker.mirror);
    const mx  = (pt) => mirrored ? { x: iw - pt.x, y: pt.y } : pt;

    const arucoQuad =
      (this.board && this.board.isVisible && this.board.boardCorners && this.board.boardCorners.length === 4)
        ? this.board.boardCorners
        : null;

    if (arucoQuad) {
      const center = _quadCenter(arucoQuad);
      const size = _quadMarkerSize(arucoQuad);
      if (!center || !size) return;

      bf.lastArucoQuad = arucoQuad.map(c => ({ x: c.x, y: c.y }));
      bf.lastArucoCenter = { x: center.x, y: center.y };
      bf.lastMarkerSize = size;
      bf.lastArucoMs = nowMs;

      // Throttle: during normal ArUco tracking, run blob learning at ~10fps.
      // The blob position doesn't change fast and ArUco is the primary tracker.
      const learnIntervalMs = 100;
      if (bf.lastBlobPos && (nowMs - bf.lastBlobMs) < learnIntervalMs) return;

      const searchImg = mx(center);
      const expectedImg = bf.lastBlobPos ? mx(bf.lastBlobPos) : null;
      const searchRadius = bf.radiusScale * size;
      const blob = _findDarkBlobInCircle(
        imageData, searchImg, searchRadius,
        { minArea: bf.minArea, maxAreaFrac: bf.maxAreaFrac, expected: expectedImg }
      );

      if (blob) {
        const blobScreen = mx(blob);
        const contourScreen = blob.contour ? blob.contour.map(mx) : null;
        bf.lastBlobPos = { x: blobScreen.x, y: blobScreen.y };
        bf.lastBlobMs = nowMs;
        bf.offset = { x: center.x - blobScreen.x, y: center.y - blobScreen.y };
        bf.debug = {
          searchCenter: center, searchRadius,
          blobPos: { x: blobScreen.x, y: blobScreen.y },
          contour: contourScreen, area: blob.area, usedFallback: false
        };
      } else {
        bf.debug = {
          searchCenter: center, searchRadius,
          blobPos: null, contour: null, area: 0, usedFallback: false
        };
      }
      return;
    }

    // ArUco not visible — run blob tracking every frame for responsive fallback.
    if (!bf.lastArucoQuad || !bf.lastArucoCenter || !bf.lastMarkerSize || !bf.offset) return;

    const expectedBlob = bf.lastBlobPos
      ? { x: bf.lastBlobPos.x, y: bf.lastBlobPos.y }
      : { x: bf.lastArucoCenter.x - bf.offset.x, y: bf.lastArucoCenter.y - bf.offset.y };

    const searchImg = mx(expectedBlob);
    const expectedImg = mx(expectedBlob);
    const searchRadius = bf.radiusScale * bf.lastMarkerSize;
    const blob = _findDarkBlobInCircle(
      imageData, searchImg, searchRadius,
      { minArea: bf.minArea, maxAreaFrac: bf.maxAreaFrac, expected: expectedImg }
    );

    if (!blob) {
      bf.debug = {
        searchCenter: expectedBlob, searchRadius,
        blobPos: null, contour: null, area: 0, usedFallback: false
      };
      return;
    }

    const blobScreen = mx(blob);
    const contourScreen = blob.contour ? blob.contour.map(mx) : null;
    bf.lastBlobPos = { x: blobScreen.x, y: blobScreen.y };
    bf.lastBlobMs = nowMs;

    const estimatedCenter = { x: blobScreen.x + bf.offset.x, y: blobScreen.y + bf.offset.y };
    const dx = estimatedCenter.x - bf.lastArucoCenter.x;
    const dy = estimatedCenter.y - bf.lastArucoCenter.y;

    const quad = bf.lastArucoQuad.map(c => ({ x: c.x + dx, y: c.y + dy }));
    this.board.boardCorners = quad;
    this.board.isVisible = true;
    this.board.visibleMarkerCount = 0;

    bf.usingFallback = true;
    bf.debug = {
      searchCenter: expectedBlob, searchRadius,
      blobPos: { x: blobScreen.x, y: blobScreen.y },
      contour: contourScreen, area: blob.area, usedFallback: true
    };
  }

  // Computes the view transformation (scale, offset) to map tracker coords → canvas coords.
  // Cached: only recomputed when dimensions or config change.
  _computeView() {
    if (this.video && this.video.elt && this.video.elt.videoWidth && this.video.elt.videoHeight) {
      this.actualVideoWidth = this.video.elt.videoWidth;
      this.actualVideoHeight = this.video.elt.videoHeight;
    }

    const vw = this.actualVideoWidth || 640;
    const vh = this.actualVideoHeight || 480;
    const pw = this.p.width;
    const ph = this.p.height;
    const trackerSize = this.tracker ? this.tracker.getCanvasSize() : { width: this.processWidth, height: this.processHeight };
    const z = (isFinite(this.viewZoom) && this.viewZoom > 0) ? this.viewZoom : 1;

    // Return cached result if inputs haven't changed (avoids allocations on every frame).
    const vc = this._viewCache;
    if (vc && vc.vw === vw && vc.vh === vh && vc.pw === pw && vc.ph === ph
        && vc.tw === trackerSize.width && vc.th === trackerSize.height
        && vc.fit === this.cameraFit && vc.z === z) {
      return vc.result;
    }

    const windowAspect = pw / ph;
    const trackerAspect = trackerSize.width / trackerSize.height;
    const videoAspect = (vw > 0 && vh > 0) ? (vw / vh) : trackerAspect;

    // If processing is square, we also DISPLAY a square center-crop of the camera feed.
    // This keeps draw() background + debug overlays + detection coordinates aligned.
    const processIsSquare = Math.abs(trackerAspect - 1) < 1e-6;
    const contentAspect = processIsSquare ? 1 : videoAspect;
    const srcCrop = (processIsSquare && vw > 0 && vh > 0)
      ? (() => {
          const cropSize = Math.min(vw, vh);
          return {
            sx: (vw - cropSize) * 0.5,
            sy: (vh - cropSize) * 0.5,
            sw: cropSize,
            sh: cropSize
          };
        })()
      : null;

    let displayWidth, displayHeight, offsetX, offsetY;
    const fit = (this.cameraFit === 'cover') ? 'cover' : 'contain';
    if (fit === 'cover') {
      if (windowAspect > contentAspect) {
        displayWidth = pw;
        displayHeight = pw / contentAspect;
        offsetX = 0;
        offsetY = (ph - displayHeight) / 2;
      } else {
        displayHeight = ph;
        displayWidth = ph * contentAspect;
        offsetX = (pw - displayWidth) / 2;
        offsetY = 0;
      }
    } else {
      if (windowAspect > contentAspect) {
        displayHeight = ph;
        displayWidth = ph * contentAspect;
        offsetX = (pw - displayWidth) / 2;
        offsetY = 0;
      } else {
        displayWidth = pw;
        displayHeight = pw / contentAspect;
        offsetX = 0;
        offsetY = (ph - displayHeight) / 2;
      }
    }

    if (z !== 1) {
      displayWidth *= z;
      displayHeight *= z;
      offsetX = (pw - displayWidth) / 2;
      offsetY = (ph - displayHeight) / 2;
    }

    const scaleX = displayWidth / trackerSize.width;
    const scaleY = displayHeight / trackerSize.height;

    const result = { displayWidth, displayHeight, offsetX, offsetY, scaleX, scaleY, trackerSize, srcCrop };
    this._viewCache = { vw, vh, pw, ph, tw: trackerSize.width, th: trackerSize.height, fit: this.cameraFit, z, result };
    return result;
  }

  // Draws the processed camera frame (tracker canvas) as the canvas background.
  _drawVideoBackgroundToCanvas(view) {
    if (!view) return;
    const p = this.p;
    if (!p) return;
    if (!this.video || !this.videoReady) return;

    const { displayWidth, displayHeight, offsetX, offsetY, srcCrop } = view;

    // Clear previous frame and draw video as background.
    try { p.clear(); } catch {}

    // IMPORTANT:
    // For perfect overlay alignment, draw the SAME processed frame that detection used.
    // The tracker draws into its own processing canvas in its loop; drawing the live <video>
    // here can be 1+ frames ahead of the last detection result, making overlays "lag".
    const processCanvas = this.tracker && this.tracker.canvas ? this.tracker.canvas : null;
    if (!processCanvas) return;
    const src = processCanvas;
    const isWebGL = !!(p && p._renderer && p._renderer.GL);
    if (isWebGL) {
      // WEBGL mode: draw the processed frame as background, then clear depth so 3D
      // content renders on top.  We draw into the _bgGraphics (2D) buffer and
      // composite it as a screen-space quad — same path debug overlays use, proven
      // to work with p5 WEBGL.
      if (!this._bgGraphics || this._bgGraphics.width !== p.width || this._bgGraphics.height !== p.height) {
        this._recreateBgGraphics();
      }
      const bg = this._bgGraphics;
      if (!bg) return;
      try { bg.clear(); } catch {}
      try {
        const ctx = bg.drawingContext;
        if (ctx && typeof ctx.drawImage === 'function') {
          ctx.drawImage(src, offsetX, offsetY, displayWidth, displayHeight);
        }
      } catch {}
      this._composite2DOverWebGL(bg);

      // Clear depth buffer so 3D AR content is not occluded by the background quad.
      try {
        const gl = p._renderer.GL;
        gl.clear(gl.DEPTH_BUFFER_BIT);
      } catch {}
      return;
    }

    // 2D canvas mode: draw directly via native context (fast, no intermediate buffer).
    try {
      const ctx = p.drawingContext;
      if (ctx && typeof ctx.drawImage === 'function') {
        ctx.drawImage(src, offsetX, offsetY, displayWidth, displayHeight);
      }
    } catch {}
  }

  // Called each frame: draws camera background, prepares AR graphics, applies pose.
  // Returns the graphics context for user 3D drawing, or null if no valid pose.
  beginARScene() {
    const p = this.p;
    this._view = this._computeView();
    if (this.videoBackground === 'none') {
      try { p.clear(); } catch {}
    } else {
      this._drawVideoBackgroundToCanvas(this._view);
    }

    this._began = false;
    this._lastTransform = null;

    if (!this.showAR || !this.board || !this.arProjection || !this._view) return null;

    // Hide scene after ArUco hasn't been seen for too long
    const dt = this._detectionTimeout;
    const nowMs = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    if (dt.lastSeenMs > 0 && (nowMs - dt.lastSeenMs) >= dt.hideAfterMs) {
      this._lastValidCorners = null;
      return null;
    }

    let corners = this.board.boardCorners;
    if (corners && corners.length === 4 && corners.every(c => c)) {
      this._lastValidCorners = corners.map(c => ({ x: c.x, y: c.y }));
    } else {
      corners = this._lastValidCorners;
    }
    if (!corners || corners.length !== 4) return null;

    // Scene initialization gate: require a close marker for stable start + FOV learn.
    const si = this._sceneInit;
    let learnFocal = true;
    if (si && si.enabled) {
      const procSize = this.tracker ? this.tracker.getCanvasSize() : { width: this.processWidth, height: this.processHeight };
      const minDim = Math.max(1, Math.min(procSize.width || 1, procSize.height || 1));
      const markerSizePx = _quadMarkerSize(corners) || 0;
      const frac = markerSizePx / minDim;
      const arucoVisible = (this.board.visibleMarkerCount === 1); // blob fallback sets 0

      if (!si.ready) {
        const alreadyCalibrating = (si.state === 'calibrating' && si.t0 != null);

        if (!alreadyCalibrating) {
          if (!arucoVisible) {
            si.state = 'waiting_marker';
            si.t0 = null;
            try { this.arProjection.resetFocalLearning?.(); } catch {}
            return null;
          }
          if (!(frac >= si.startFrac)) {
            si.state = 'move_closer';
            si.t0 = null;
            try { this.arProjection.resetFocalLearning?.(); } catch {}
            return null;
          }
        }

        // Start/continue calibration window. We SHOW the scene during calibration.
        if (si.t0 == null) {
          si.t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
          try { this.arProjection.resetFocalLearning?.(); } catch {}
        }
        si.state = 'calibrating';

        const nowMs = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
        const elapsed = nowMs - si.t0;

        // Learn only while marker is large enough.
        learnFocal = (frac >= si.learnFrac);

        if (elapsed >= si.learnMs) {
          // Require enough samples before locking; otherwise keep calibrating.
          const sCount = (this.arProjection && this.arProjection._focal && Array.isArray(this.arProjection._focal.samples))
            ? this.arProjection._focal.samples.length
            : 0;
          if (sCount >= (si.minSamples || 0)) {
            try { this.arProjection.lockFocal?.(); } catch {}
            si.ready = true;
            si.state = 'ready';
          }
        }
      } else {
        si.state = 'ready';
        learnFocal = false;
      }
    }

    const { scaleX, scaleY, offsetX, offsetY } = this._view;
    const scaledCorners = corners.map(c => ({ x: c.x * scaleX + offsetX, y: c.y * scaleY + offsetY }));

    // When a smoothed reconstructed quad is available, use it as the primary
    // corners for the homography so the entire pose (not just focal length) is stable.
    const rq = this._reconstructedQuad;
    const poseCorners = (rq && rq.length === 4)
      ? rq.map(c => ({ x: c.x * scaleX + offsetX, y: c.y * scaleY + offsetY }))
      : scaledCorners;

    if (!this.arProjection.update(poseCorners)) return null;

    const target = this._useMainWebGL ? p : this.arGraphics;
    if (!target) return null;

    const clip = this._clipping;
    const ok = this.arProjection.applyTo(target, {
      learnFocal,
      clear: !(this._useMainWebGL && this.videoBackground !== 'none'),
      nearPlane: clip.near,
      farPlane: clip.far
    });
    if (!ok) return null;

    this._began = true;
    this._lastTransform = (this.arProjection.getLastAppliedTransform && this.arProjection.getLastAppliedTransform())
      || null;

    // Compute motion blur strength from AR pose delta
    this._motionBlurStrength = 0;
    const mb = this._motionBlur;
    if (mb && mb.enabled && this._lastTransform && this._lastTransform.center) {
      const c = this._lastTransform.center;
      const sz = this._lastTransform.markerSize || 1;
      const prev = mb._prevCenter;
      if (prev && prev.sz > 0) {
        const delta = Math.hypot(c.x - prev.x, c.y - prev.y) / sz;
        const sizeDelta = Math.abs(sz - prev.sz) / prev.sz;
        const raw = delta + sizeDelta * 0.5;
        const ema = mb._ema || 0.4;
        mb._poseMotion = (mb._poseMotion || 0) + (raw - (mb._poseMotion || 0)) * ema;
        this._motionBlurStrength = Math.max(0, Math.min(1,
          (mb._poseMotion - mb.deadband) / (mb.moveLevel - mb.deadband)));
      }
      mb._prevCenter = { x: c.x, y: c.y, sz };
    }

    return this._useMainWebGL ? true : target;
  }

  // Finishes the AR frame: composites 3D content + debug overlays + UI.
  endARScene() {
    const p = this.p;
    const nowMs = this._nowMs();
    if (!this._view) this._view = this._computeView();

    if (this._began && this.arProjection && (this._useMainWebGL || this.arGraphics)) {
      if (this._useMainWebGL) {
        try { p.pop(); } catch {}
        // Motion blur: CSS Gaussian blur via 2D canvas filter
        if (this._motionBlurStrength > 0.01) {
          try {
            const s = this._motionBlurStrength;
            const maxPx = this._motionBlur.maxBlurPx || 8;
            const radius = s * maxPx;
            const bw = p.width, bh = p.height;
            if (!this._blurBuf || this._blurBuf.width !== bw || this._blurBuf.height !== bh) {
              try { this._blurBuf?.remove?.(); } catch {}
              this._blurBuf = p.createGraphics(bw, bh);
            }
            const ctx = this._blurBuf.drawingContext;
            ctx.filter = `blur(${radius.toFixed(1)}px)`;
            ctx.drawImage(p.canvas, 0, 0, bw, bh);
            ctx.filter = 'none';
            const hw = bw * 0.5, hh = bh * 0.5;
            const hasHint = typeof p.hint === 'function';
            p.push();
            if (hasHint) p.hint(p.DISABLE_DEPTH_TEST);
            p.noLights();
            p.resetMatrix();
            p.ortho(-hw, hw, hh, -hh, -1000, 1000);
            p.translate(-hw, -hh, 0);
            p.image(this._blurBuf, 0, p.height, p.width, -p.height);
            if (hasHint) p.hint(p.ENABLE_DEPTH_TEST);
            p.pop();
          } catch {}
        }
      } else if (this.arGraphics) {
        this.arProjection.finishAndDraw(this.arGraphics, p);
      }
      this._began = false;
    }
    // Hold last AR frame briefly during tracker/camera restarts to avoid blink.
    else if (this.showAR && this.arGraphics && (this._freezeARUntilMs || 0) > nowMs) {
      if (!this._useMainWebGL) {
        try { p.image(this.arGraphics, 0, 0); } catch {}
      }
    }

    // Scene initialization indicator
    if (this._sceneInit && this._sceneInit.enabled && !this._sceneInit.ready) {
      this._recreateUiGraphics();
      const ug = this._uiGraphics;
      if (ug) {
        try { ug.clear(); } catch {}
        const drew = this._drawSceneInitIndicatorTo(ug, nowMs);
        if (drew) {
          if (this._useMainWebGL) this._composite2DOverWebGL(ug);
          else {
            try { p.image(ug, 0, 0); } catch {}
          }
        }
      }
    }

    if (!this.showDebug && !this.showVersion) return;

    const view = this._view || this._computeView();
    if (this._useMainWebGL) {
      if (!this._debugGraphics || this._debugGraphics.width !== p.width || this._debugGraphics.height !== p.height) {
        this._recreateDebugGraphics();
      }
      const dg = this._debugGraphics;
      if (dg) {
        try { dg.clear(); } catch {}
        if (this.showDebug) this._drawDebugOverlay2D(dg, view);
        if (this.showVersion) this._drawVersionLabel(dg);
        this._composite2DOverWebGL(dg);
      }
    } else {
      if (this.showDebug) this._drawDebugOverlay2D(p, view);
      if (this.showVersion) this._drawVersionLabel(p);
    }
  }

  _drawVersionLabel(g) {
    g.push();
    g.fill(255, 255, 255, 120);
    g.noStroke();
    g.textSize(11);
    g.textAlign(g.RIGHT || this.p.RIGHT, g.BOTTOM || this.p.BOTTOM);
    g.text('p5.aruco v' + VERSION, g.width - 6, g.height - 4);
    g.pop();
  }
}

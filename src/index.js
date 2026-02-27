// ═══════════════════════════════════════════════════════════════════════════════
// p5.aruco.js — ArUco AR addon library for p5.js
// ═══════════════════════════════════════════════════════════════════════════════
export { VERSION } from './version.js';
// AR pipeline: camera → marker detection → pose estimation → 3D render.
// Core detection is raw; blob fallback provides backup tracking when ArUco is lost.
//
// Extends p5 via p5.prototype so initAR() is available as a global function
// in global mode, just like createCanvas() or background().
//
// Modules:
//   dictionary.js  — ArUco 4x4 codes + dictionary registration
//   utils.js       — Geometry helpers, blob detection, camera stop
//   board.js       — SingleMarkerBoard abstraction
//   tracker.js     — Camera frame → ArUco detection loop
//   projection.js  — Homography → 3D pose decomposition
//   debug.js       — Visual debug overlays
//   session.js     — Main session (orchestrates everything)
//   index.js       — Addon entry: attaches initAR() to p5.prototype
// ═══════════════════════════════════════════════════════════════════════════════

import { ARP5Session } from './session.js';

// ─── Default configuration ───────────────────────────────────────────────────

const DEFAULT_OPTIONS = {
  cameraFit: 'cover',
  viewZoom: 1.0,
  fixedFovDeg: 50,
  mirrorDisplay: false,
  outputRotation: 0,
  videoBackground: 'canvas',
  renderFps: null,
  detectionConfig: {
    processWidth: 480,
    processHeight: 480,
    camera: { captureWidth: 720, captureHeight: 720, frameRate: 30 },
    singleMarker: true,
    singleMarkerId: 42,
    tracker: { maxHammingDistance: 1, useVideoFrameCallback: true },
    blobFallback: { enabled: true, radiusScale: 0.8 },
    cornerRefine: {
      mode: 'subPix',
      samples: 9,
      searchPx: 3,
      probePx: 1.5,
      maxMovePx: 4,
      minSizePx: 0,
      minEdgeScore: 8,
      subpixWin: 3,
      subpixIters: 6,
      subpixEps: 0.02
    },
    detectionTimeout: { hideAfterMs: 350, minSizePx: 20 },
    sceneInit: { enabled: true, startFrac: 0.40, learnFrac: 0.20, learnMs: 1200, minSamples: 10 }
  },
  clipping: { near: 100, far: 10000 },
  priorRotationBlend: 0.8,   // 0..1, blends final pose rotation toward prior
  continuousFovUpdate: false,
  motionBlur: {
    enabled: false,
    deadband: 0.003, moveLevel: 0.04, maxBlurPx: 4
  },
  fullscreenOnTap: true,
  showDebug: false,
  showVersion: false,
  showAR: true,
  autoResize: true
};

// ─── Option merge helper ─────────────────────────────────────────────────────

function mergeOptions(base, over) {
  if (!over) return base;
  const out = { ...base, ...over };
  const dcB = base.detectionConfig || {};
  const dcO = over.detectionConfig || {};
  out.detectionConfig = { ...dcB, ...dcO };
  out.detectionConfig.tracker = { ...(dcB.tracker || {}), ...(dcO.tracker || {}) };
  out.detectionConfig.camera = { ...(dcB.camera || {}), ...(dcO.camera || {}) };
  out.detectionConfig.blobFallback = { ...(dcB.blobFallback || {}), ...(dcO.blobFallback || {}) };
  out.detectionConfig.cornerRefine = { ...(dcB.cornerRefine || {}), ...(dcO.cornerRefine || {}) };
  out.detectionConfig.detectionTimeout = { ...(dcB.detectionTimeout || {}), ...(dcO.detectionTimeout || {}) };
  out.detectionConfig.sceneInit = { ...(dcB.sceneInit || {}), ...(dcO.sceneInit || {}) };
  out.clipping = { ...(base.clipping || {}), ...(over.clipping || {}) };
  out.motionBlur = { ...(base.motionBlur || {}), ...(over.motionBlur || {}) };
  return out;
}

// ─── p5.js addon: attach initAR to prototype ────────────────────────────────

/**
 * Initializes AR tracking and returns a session object.
 * Call in setup() after createCanvas(w, h, WEBGL).
 *
 * @param {Object} [options] — Config overrides (merged with defaults)
 * @returns {Object} AR session with beginARScene() / endARScene()
 */
p5.prototype.initAR = function (options) {
  const merged = mergeOptions(DEFAULT_OPTIONS, options || null);
  const session = new ARP5Session(this, merged);
  return session.init();
};

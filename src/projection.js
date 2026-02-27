// ─── AR Projection ───────────────────────────────────────────────────────────

// Pre-allocated helpers (avoid per-frame allocations).
const _medianScratch = [];
function _medianOfArray(arr) {
  if (!arr || !arr.length) return null;
  _medianScratch.length = 0;
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i];
    if (typeof v === 'number' && isFinite(v)) _medianScratch.push(v);
  }
  const n = _medianScratch.length;
  if (!n) return null;
  _medianScratch.sort((x, y) => x - y);
  const mid = (n / 2) | 0;
  return (n % 2) ? _medianScratch[mid] : (_medianScratch[mid - 1] + _medianScratch[mid]) * 0.5;
}

// Source plane for DLT homography (marker space -100..100).
const _MARKER_SRC_PLANE = [
  { x: -100, y: -100 },
  { x: 100, y: -100 },
  { x: 100, y: 100 },
  { x: -100, y: 100 }
];

// Computes homography from marker corners, decomposes into 3D pose,
// and applies the resulting transform to a p5.js WebGL graphics context.
export class ARProjection {
  constructor() {
    this._valid = false;
    this._dstCorners = null;
    this._lastAppliedTransform = null;

    // Focal length stabilization: collects VP-based samples, locks after enough data,
    // then allows slow re-learning with deadband + cooldown to prevent jitter.
    this._focal = {
      value: null,
      locked: false,
      samples: [],
      lockAfter: 12,
      maxSamples: 20,
      updateAlpha: 0.02,
      deadbandPct: 0.03,
      cooldownMs: 250,
      lastUpdateMs: 0
    };
    // Rotation/normal prior used to stabilize VP estimates.
    this._rotStab = {
      enabled: true,
      alpha: 0.45,     // EMA on orientation basis vectors (higher = less smoothing)
      r1: null,
      r2: null,
      r3: null,
      vpGatePx: 40,    // base tolerance in px
      vpGateScale: 0.6 // + markerSize * scale
    };
    this._priorRotationBlend = 0.0; // 0..1 blend final pose rotation toward prior
    this._fixedFovDeg = null; // when set, bypass VP focal estimation/learning

  }

  setFixedFovDeg(deg) {
    if (typeof deg === 'number' && isFinite(deg) && deg > 5 && deg < 175) {
      this._fixedFovDeg = deg;
      this._focal.locked = true;
      return;
    }
    this._fixedFovDeg = null;
    this._focal.locked = false;
  }

  // Resets focal length learning state.
  resetFocalLearning() {
    const f = this._focal;
    if (!f) return;
    f.value = null;
    f.locked = false;
    f.samples = [];
    f.lastUpdateMs = 0;
  }

  // Locks focal length to current median of collected samples.
  lockFocal() {
    const f = this._focal;
    if (!f) return;
    if (f.value == null || !isFinite(f.value)) {
      const m = _medianOfArray(f.samples);
      if (m != null) f.value = m;
    }
    if (f.value != null && isFinite(f.value)) f.locked = true;
  }

  // Returns the transform last used by applyTo() (for debug overlays).
  getLastAppliedTransform() {
    return this._lastAppliedTransform;
  }
  
  // Updates the projection with new board corners [TL, TR, BR, BL].
  update(corners) {
    if (!corners || corners.length !== 4) {
      this._valid = false;
      this._dstCorners = null;
      return false;
    }
    
    for (const c of corners) {
      if (!c || !isFinite(c.x) || !isFinite(c.y)) {
        return false;
      }
    }
    
    this._dstCorners = corners;
    this._valid = true;
    return true;
  }


  // Returns transform data (center, size, vanishing points) for the current corners.
  getTransform() {
    if (!this._dstCorners || this._dstCorners.length !== 4 || !this._valid) return null;
    
    const [tl, tr, br, bl] = this._dstCorners;
    
    // Center of marker in screen coords
    const center = {
      x: (tl.x + tr.x + br.x + bl.x) / 4,
      y: (tl.y + tr.y + br.y + bl.y) / 4
    };
    
    // Marker size (average edge length)
    const topEdge = Math.hypot(tr.x - tl.x, tr.y - tl.y);
    const bottomEdge = Math.hypot(br.x - bl.x, br.y - bl.y);
    const leftEdge = Math.hypot(bl.x - tl.x, bl.y - tl.y);
    const rightEdge = Math.hypot(br.x - tr.x, br.y - tr.y);
    const markerSize = (topEdge + bottomEdge + leftEdge + rightEdge) / 4;

    // Vanishing points of the two orthogonal board directions.
    // Used by applyTo() to estimate camera focal length for projective pose.
    let rawHorizVP = this._computeVanishingPoint(tl, tr, bl, br);
    let rawVertVP = this._computeVanishingPoint(tl, bl, tr, br);

    return {
      center,
      markerSize,
      _corners: [tl, tr, br, bl],
      _horizVP: rawHorizVP,
      _vertVP: rawVertVP,
    };
  }

  // Intersects two line pairs (p1→p2, p3→p4) to find the vanishing point.
  // Returns null when the lines are nearly parallel.
  _computeVanishingPoint(p1, p2, p3, p4) {
    const a1 = p2.y - p1.y;
    const b1 = p1.x - p2.x;
    const c1 = a1 * p1.x + b1 * p1.y;
    const a2 = p4.y - p3.y;
    const b2 = p3.x - p4.x;
    const c2 = a2 * p3.x + b2 * p3.y;
    const det = a1 * b2 - a2 * b1;
    if (Math.abs(det) < 0.001) return null;
    
    return {
      x: (b2 * c1 - b1 * c2) / det,
      y: (a1 * c2 - a2 * c1) / det
    };
  }

  _projectVanishingFromDir(dir, f, cx, cy) {
    if (!dir || !isFinite(dir.x) || !isFinite(dir.y) || !isFinite(dir.z)) return null;
    if (Math.abs(dir.z) < 1e-5) return null;
    return {
      x: cx + f * (dir.x / dir.z),
      y: cy + f * (dir.y / dir.z)
    };
  }

  _blendVP(rawVp, predVp, markerSize) {
    if (!predVp) return rawVp;
    if (!rawVp) return predVp;
    const dx = rawVp.x - predVp.x;
    const dy = rawVp.y - predVp.y;
    const dist = Math.hypot(dx, dy);
    const gate = this._rotStab.vpGatePx + (markerSize || 0) * this._rotStab.vpGateScale;
    const t = Math.min(1, Math.max(0, dist / Math.max(1, gate)));
    const wPred = t * t; // farther from prediction => trust prediction more
    return {
      x: rawVp.x * (1 - wPred) + predVp.x * wPred,
      y: rawVp.y * (1 - wPred) + predVp.y * wPred
    };
  }

  _poseFromHomography(H, f, cx, cy) {
    const invFx = 1 / f, invCx = -cx / f;
    const invFy = 1 / f, invCy = -cy / f;
    const B00 = invFx * H[0][0] + invCx * H[2][0];
    const B01 = invFx * H[0][1] + invCx * H[2][1];
    const B02 = invFx * H[0][2] + invCx * H[2][2];
    const B10 = invFy * H[1][0] + invCy * H[2][0];
    const B11 = invFy * H[1][1] + invCy * H[2][1];
    const B12 = invFy * H[1][2] + invCy * H[2][2];
    const B20 = H[2][0];
    const B21 = H[2][1];
    const B22 = H[2][2];

    let b1x = B00, b1y = B10, b1z = B20;
    let b2x = B01, b2y = B11, b2z = B21;
    let b3x = B02, b3y = B12, b3z = B22;

    const n1 = Math.hypot(b1x, b1y, b1z);
    const n2 = Math.hypot(b2x, b2y, b2z);
    const s = 1 / ((n1 + n2) * 0.5 || 1);
    b1x *= s; b1y *= s; b1z *= s;
    b2x *= s; b2y *= s; b2z *= s;
    b3x *= s; b3y *= s; b3z *= s;

    let nn = Math.hypot(b1x, b1y, b1z) || 1;
    let r1x = b1x / nn, r1y = b1y / nn, r1z = b1z / nn;
    const d12 = r1x * b2x + r1y * b2y + r1z * b2z;
    let r2x = b2x - r1x * d12, r2y = b2y - r1y * d12, r2z = b2z - r1z * d12;
    nn = Math.hypot(r2x, r2y, r2z) || 1;
    r2x /= nn; r2y /= nn; r2z /= nn;
    let r3x = r1y * r2z - r1z * r2y;
    let r3y = r1z * r2x - r1x * r2z;
    let r3z = r1x * r2y - r1y * r2x;
    nn = Math.hypot(r3x, r3y, r3z) || 1;
    r3x /= nn; r3y /= nn; r3z /= nn;

    if (b3z < 0) {
      r1x = -r1x; r1y = -r1y; r1z = -r1z;
      r2x = -r2x; r2y = -r2y; r2z = -r2z;
      r3x = -r3x; r3y = -r3y; r3z = -r3z;
      b3x = -b3x; b3y = -b3y; b3z = -b3z;
    }
    return { r1x, r1y, r1z, r2x, r2y, r2z, r3x, r3y, r3z, b3x, b3y, b3z };
  }

  _updateRotationPrior(pose) {
    const rs = this._rotStab;
    if (!rs.enabled || !pose) return;
    if (!rs.r1 || !rs.r2 || !rs.r3) {
      rs.r1 = { x: pose.r1x, y: pose.r1y, z: pose.r1z };
      rs.r2 = { x: pose.r2x, y: pose.r2y, z: pose.r2z };
      rs.r3 = { x: pose.r3x, y: pose.r3y, z: pose.r3z };
      return;
    }
    const a = Math.min(1, Math.max(0.01, rs.alpha));
    rs.r1.x += a * (pose.r1x - rs.r1.x); rs.r1.y += a * (pose.r1y - rs.r1.y); rs.r1.z += a * (pose.r1z - rs.r1.z);
    rs.r2.x += a * (pose.r2x - rs.r2.x); rs.r2.y += a * (pose.r2y - rs.r2.y); rs.r2.z += a * (pose.r2z - rs.r2.z);
    // Re-orthonormalize basis from smoothed r1/r2.
    let n1 = Math.hypot(rs.r1.x, rs.r1.y, rs.r1.z) || 1;
    rs.r1.x /= n1; rs.r1.y /= n1; rs.r1.z /= n1;
    const d12 = rs.r1.x * rs.r2.x + rs.r1.y * rs.r2.y + rs.r1.z * rs.r2.z;
    rs.r2.x -= rs.r1.x * d12; rs.r2.y -= rs.r1.y * d12; rs.r2.z -= rs.r1.z * d12;
    let n2 = Math.hypot(rs.r2.x, rs.r2.y, rs.r2.z) || 1;
    rs.r2.x /= n2; rs.r2.y /= n2; rs.r2.z /= n2;
    rs.r3.x = rs.r1.y * rs.r2.z - rs.r1.z * rs.r2.y;
    rs.r3.y = rs.r1.z * rs.r2.x - rs.r1.x * rs.r2.z;
    rs.r3.z = rs.r1.x * rs.r2.y - rs.r1.y * rs.r2.x;
    let n3 = Math.hypot(rs.r3.x, rs.r3.y, rs.r3.z) || 1;
    rs.r3.x /= n3; rs.r3.y /= n3; rs.r3.z /= n3;
  }
  
  // Applies the AR pose to a p5 WEBGL graphics context (homography → R|t decomposition).
  // After calling, draw your 3D content with origin at marker center, ±100 units.
  //   options.lighting  — add default lighting (default true)
  //   options.learnFocal — update focal length estimator (default true)
  //   options.clear      — clear graphics before drawing (default true)
  applyTo(g, options = {}) {
    const transform = this.getTransform();
    if (!transform || !g) return false;

    this._lastAppliedTransform = transform;
    const { lighting = true, learnFocal = true, clear = true, nearPlane = 1, farPlane = 10000 } = options;
    if (clear) g.clear();
    g.push();

    if (!transform._corners || transform._corners.length !== 4) return false;
    const [tl, tr, br, bl] = transform._corners;

    // Camera intrinsics: principal point at canvas center, square pixels.
    const cx = g.width / 2;
    const cy = g.height / 2;

    // Estimate focal length from orthogonal vanishing points:
    //   f² = -((v1 - c) · (v2 - c))
    // First, derive a rotation prior from current corners and previous focal.
    const H = this._computeHomography(_MARKER_SRC_PLANE, [tl, tr, br, bl]);
    if (!H) return false;
    const hasFixedFov = (typeof this._fixedFovDeg === 'number' && isFinite(this._fixedFovDeg));
    const fFixed = hasFixedFov
      ? (g.height / (2 * Math.tan((this._fixedFovDeg * Math.PI / 180) * 0.5)))
      : null;
    const fPrior = (fFixed != null && isFinite(fFixed) && fFixed > 0)
      ? fFixed
      : (this._focal.value != null && isFinite(this._focal.value))
      ? this._focal.value
      : (g.height * 0.866);
    const posePrior = this._poseFromHomography(H, fPrior, cx, cy);
    this._updateRotationPrior(posePrior);

    const rawHoriz = transform._horizVP ? { x: transform._horizVP.x, y: transform._horizVP.y } : null;
    const rawVert = transform._vertVP ? { x: transform._vertVP.x, y: transform._vertVP.y } : null;
    let vpHoriz = rawHoriz;
    let vpVert = rawVert;
    let predH = null;
    let predV = null;
    let distH = null;
    let distV = null;
    let gatePx = null;
    if (this._rotStab.r1 && this._rotStab.r2) {
      predH = this._projectVanishingFromDir(this._rotStab.r1, fPrior, cx, cy);
      predV = this._projectVanishingFromDir(this._rotStab.r2, fPrior, cx, cy);
      gatePx = this._rotStab.vpGatePx + (transform.markerSize || 0) * this._rotStab.vpGateScale;
      if (rawHoriz && predH) distH = Math.hypot(rawHoriz.x - predH.x, rawHoriz.y - predH.y);
      if (rawVert && predV) distV = Math.hypot(rawVert.x - predV.x, rawVert.y - predV.y);
      vpHoriz = this._blendVP(vpHoriz, predH, transform.markerSize);
      vpVert = this._blendVP(vpVert, predV, transform.markerSize);
      transform._horizVP = vpHoriz;
      transform._vertVP = vpVert;
    }
    transform._vpRawHoriz = rawHoriz;
    transform._vpRawVert = rawVert;
    transform._vpPredHoriz = predH;
    transform._vpPredVert = predV;
    transform._vpBlendGatePx = gatePx;
    transform._vpRawPredDistH = distH;
    transform._vpRawPredDistV = distV;
    transform._rotPoseNormal = posePrior ? { x: posePrior.r3x, y: posePrior.r3y, z: posePrior.r3z } : null;
    transform._rotPriorNormal = (this._rotStab.r3 && isFinite(this._rotStab.r3.x))
      ? { x: this._rotStab.r3.x, y: this._rotStab.r3.y, z: this._rotStab.r3.z }
      : null;

    let f = null;
    let fValid = false;
    if (hasFixedFov && fFixed != null && isFinite(fFixed) && fFixed > 0) {
      f = fFixed;
      fValid = true;
    } else if (vpHoriz && vpVert) {
      const vx1 = vpHoriz.x - cx;
      const vy1 = vpHoriz.y - cy;
      const vx2 = vpVert.x - cx;
      const vy2 = vpVert.y - cy;
      const f2 = -(vx1 * vx2 + vy1 * vy2);
      if (isFinite(f2) && f2 > 1) {
        f = Math.sqrt(f2);
        fValid = true;
      }
    }
    // Fallback focal length ~60° vertical FOV (p5 default-ish)
    if (!f) f = g.height * 0.866;

    // Clamp + focal learning (median-based, auto-locks after enough samples)
    const minF = g.height * 0.25;
    const maxF = g.height * 6.0;
    const fClamped = Math.max(minF, Math.min(maxF, f));
    const foc = this._focal;

    if (hasFixedFov) {
      foc.value = fClamped;
      foc.locked = true;
      foc.samples.length = 0;
    } else if (learnFocal && fValid) {
      if (!foc.locked) {
        // Collecting initial samples — lock once we have enough
        foc.samples.push(fClamped);
        if (foc.samples.length > (foc.maxSamples || 20)) foc.samples.shift();
        const m = _medianOfArray(foc.samples);
        if (m != null) foc.value = m;
        if (foc.samples.length >= (foc.lockAfter || 12)) {
          foc.locked = true;
        }
      } else if (foc.continuousUpdate) {
        // Post-lock slow tracking with deadband + cooldown to prevent jitter
        const nowMs = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
        if ((nowMs - (foc.lastUpdateMs || 0)) >= (foc.cooldownMs || 250)) {
          const diff = Math.abs(fClamped - foc.value) / foc.value;
          if (diff > (foc.deadbandPct || 0.03)) {
            foc.value += (fClamped - foc.value) * (foc.updateAlpha || 0.02);
            foc.lastUpdateMs = nowMs;
          }
        }
      }
    }

    const fUsed = (foc.value != null && isFinite(foc.value)) ? foc.value : fClamped;

    // Projection matrix from estimated focal length
    const fovy = 2 * Math.atan(g.height / (2 * fUsed));
    g.perspective(fovy, g.width / g.height, nearPlane, farPlane);
    g.camera(0, 0, 0, 0, 0, -1, 0, 1, 0);

    const pose = this._poseFromHomography(H, fUsed, cx, cy);
    if (!pose) return false;
    let { r1x, r1y, r1z, r2x, r2y, r2z, r3x, r3y, r3z, b3x, b3y, b3z } = pose;

    // Optional final rotation blend toward the smoothed prior basis.
    const rb = Math.max(0, Math.min(1, Number(this._priorRotationBlend) || 0));
    if (rb > 0 && this._rotStab && this._rotStab.r1 && this._rotStab.r2 && this._rotStab.r3) {
      r1x = (1 - rb) * r1x + rb * this._rotStab.r1.x;
      r1y = (1 - rb) * r1y + rb * this._rotStab.r1.y;
      r1z = (1 - rb) * r1z + rb * this._rotStab.r1.z;
      r2x = (1 - rb) * r2x + rb * this._rotStab.r2.x;
      r2y = (1 - rb) * r2y + rb * this._rotStab.r2.y;
      r2z = (1 - rb) * r2z + rb * this._rotStab.r2.z;

      // Re-orthonormalize blended rotation basis.
      let n1 = Math.hypot(r1x, r1y, r1z) || 1;
      r1x /= n1; r1y /= n1; r1z /= n1;
      const d12 = r1x * r2x + r1y * r2y + r1z * r2z;
      r2x -= r1x * d12; r2y -= r1y * d12; r2z -= r1z * d12;
      let n2 = Math.hypot(r2x, r2y, r2z) || 1;
      r2x /= n2; r2y /= n2; r2z /= n2;
      r3x = r1y * r2z - r1z * r2y;
      r3y = r1z * r2x - r1x * r2z;
      r3z = r1x * r2y - r1y * r2x;
      let n3 = Math.hypot(r3x, r3y, r3z) || 1;
      r3x /= n3; r3y /= n3; r3z /= n3;
    }

    // CV → p5 coords (flip Z), then apply model matrix
    g.applyMatrix(
      r1x, r1y, -r1z, 0,
      r2x, r2y, -r2z, 0,
      r3x, r3y, -r3z, 0,
      b3x, b3y, -b3z, 1
    );

    // Flip Z so +Z points "out of sticker" toward camera
    g.scale(1, 1, -1);

    if (lighting) {
      g.ambientLight(100);
      g.directionalLight(200, 200, 200, 0.5, 0.5, -1);
      g.directionalLight(100, 100, 100, -0.5, -0.5, -1);
    }
    
    return true;
  }
  
  // Finishes AR drawing (pops matrix) and composites onto the main canvas.
  finishAndDraw(g, p, x = 0, y = 0) {
    if (!g) return;
    g.pop();
    p.image(g, x, y);
  }
  
  // DLT homography solver (4 point pairs → 3×3 matrix).
  // Uses pre-allocated Float64Array buffers to avoid per-frame GC pressure.
  _computeHomography(src, dst) {
    if (!this._dltM) {
      this._dltM = new Float64Array(72);  // 8 rows x 9 cols
      this._dltH = new Float64Array(9);
      this._dltResult = [[0,0,0],[0,0,0],[0,0,0]];
    }
    const M = this._dltM;
    const h = this._dltH;

    // Fill A matrix (2 rows per point pair)
    for (let i = 0; i < 4; i++) {
      const sx = src[i].x, sy = src[i].y;
      const dx = dst[i].x, dy = dst[i].y;
      const r0 = (i * 2) * 9;
      M[r0]=-sx; M[r0+1]=-sy; M[r0+2]=-1; M[r0+3]=0; M[r0+4]=0; M[r0+5]=0;
      M[r0+6]=dx*sx; M[r0+7]=dx*sy; M[r0+8]=dx;
      const r1 = r0 + 9;
      M[r1]=0; M[r1+1]=0; M[r1+2]=0; M[r1+3]=-sx; M[r1+4]=-sy; M[r1+5]=-1;
      M[r1+6]=dy*sx; M[r1+7]=dy*sy; M[r1+8]=dy;
    }

    // Forward elimination with partial pivoting
    const R = 8, C = 9;
    for (let col = 0; col < R; col++) {
      let maxRow = col, maxVal = Math.abs(M[col * C + col]);
      for (let row = col + 1; row < R; row++) {
        const v = Math.abs(M[row * C + col]);
        if (v > maxVal) { maxVal = v; maxRow = row; }
      }
      if (maxVal < 1e-10) continue;
      if (maxRow !== col) {
        // Swap rows
        const a = col * C, b = maxRow * C;
        for (let j = 0; j < C; j++) {
          const tmp = M[a + j]; M[a + j] = M[b + j]; M[b + j] = tmp;
        }
      }
      const pivotOff = col * C;
      const pivotVal = M[pivotOff + col];
      for (let row = col + 1; row < R; row++) {
        const rOff = row * C;
        const factor = M[rOff + col] / pivotVal;
        for (let j = col; j < C; j++) M[rOff + j] -= factor * M[pivotOff + j];
      }
    }

    // Back substitution (h[8] = 1 as free variable)
    h.fill(0);
    h[8] = 1;
    for (let row = R - 1; row >= 0; row--) {
      const rOff = row * C;
      let pivotCol = -1;
      for (let col = 0; col < 8; col++) {
        if (Math.abs(M[rOff + col]) > 1e-10) { pivotCol = col; break; }
      }
      if (pivotCol === -1) continue;
      let sum = -M[rOff + 8] * h[8];
      for (let col = pivotCol + 1; col < 8; col++) sum -= M[rOff + col] * h[col];
      h[pivotCol] = sum / M[rOff + pivotCol];
    }

    const r = this._dltResult;
    r[0][0]=h[0]; r[0][1]=h[1]; r[0][2]=h[2];
    r[1][0]=h[3]; r[1][1]=h[4]; r[1][2]=h[5];
    r[2][0]=h[6]; r[2][1]=h[7]; r[2][2]=h[8];
    return r;
  }
}

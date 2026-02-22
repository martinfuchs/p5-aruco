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
    let f = null;
    let fValid = false;
    if (transform._horizVP && transform._vertVP) {
      const vx1 = transform._horizVP.x - cx;
      const vy1 = transform._horizVP.y - cy;
      const vx2 = transform._vertVP.x - cx;
      const vy2 = transform._vertVP.y - cy;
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

    if (learnFocal && fValid) {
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

    // Homography: marker plane (±100 units) → screen pixels
    const H = this._computeHomography(_MARKER_SRC_PLANE, [tl, tr, br, bl]);
    if (!H) return false;

    // Inline K⁻¹ * H (avoids intermediate array allocation)
    const invFx = 1 / fUsed, invCx = -cx / fUsed;
    const invFy = 1 / fUsed, invCy = -cy / fUsed;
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

    // Gram-Schmidt orthonormalization (all inline scalars)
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

    // Ensure marker is in front of camera (t.z > 0 in CV coords)
    if (b3z < 0) {
      r1x = -r1x; r1y = -r1y; r1z = -r1z;
      r2x = -r2x; r2y = -r2y; r2z = -r2z;
      r3x = -r3x; r3y = -r3y; r3z = -r3z;
      b3x = -b3x; b3y = -b3y; b3z = -b3z;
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

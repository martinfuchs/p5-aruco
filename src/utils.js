// ─── Geometry Helpers & Utilities ─────────────────────────────────────────────

import { CV } from './vendor/cv.js';

// Returns the center {x,y} of a 4-corner quad.
export function _quadCenter(quad) {
  if (!quad || quad.length !== 4) return null;
  let x = 0, y = 0;
  for (const c of quad) { x += c.x; y += c.y; }
  return { x: x / 4, y: y / 4 };
}

// Returns the longest edge length of a 4-corner quad (used as marker size metric).
export function _quadMarkerSize(quad) {
  if (!quad || quad.length !== 4) return null;
  const d = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const s0 = d(quad[0], quad[1]);
  const s1 = d(quad[1], quad[2]);
  const s2 = d(quad[2], quad[3]);
  const s3 = d(quad[3], quad[0]);
  const m = Math.max(s0, s1, s2, s3);
  return isFinite(m) ? m : null;
}

// Reusable buffers for blob detection — avoids per-frame allocations / GC pressure.
const _blobBuf = { cap: 0, gray: null, bin: null, border: null };
const _ringCos = [1, 0.7071, 0, -0.7071, -1, -0.7071, 0, 0.7071];
const _ringSin = [0, 0.7071, 1, 0.7071, 0, -0.7071, -1, -0.7071];

function _ensureBlobBuffers(n) {
  if (_blobBuf.cap >= n) return;
  _blobBuf.cap = n;
  _blobBuf.gray = new Array(n);
  _blobBuf.bin  = new Array(n);
  // binaryBorder needs (w+2)*(h+2) but we over-allocate; findContours reuses it.
  _blobBuf.border = new Array(n + (Math.ceil(Math.sqrt(n)) + 2) * 4);
}

// Finds the best blob within a circular ROI using CV adaptive threshold + contour detection.
// Returns {x, y, area, contour} or null.
// `contour` is an array of {x, y} points in full-image coords for debug drawing.
export function _findDarkBlobInCircle(imageData, center, radiusPx, options = {}) {
  const w = imageData?.width || 0;
  const h = imageData?.height || 0;
  const data = imageData?.data;
  if (!data || w <= 0 || h <= 0) return null;
  if (!center || !isFinite(center.x) || !isFinite(center.y)) return null;
  const r = Math.max(1, Number(radiusPx) || 0);
  const minArea = Math.max(0, Math.floor(Number(options.minArea ?? 4)));
  const maxAreaFrac = Math.max(0.001, Math.min(1, Number(options.maxAreaFrac ?? 0.25)));
  const expected = options.expected && isFinite(options.expected.x) && isFinite(options.expected.y) ? options.expected : null;

  const cx = center.x;
  const cy = center.y;
  const x0 = Math.max(0, Math.floor(cx - r));
  const y0 = Math.max(0, Math.floor(cy - r));
  const x1 = Math.min(w - 1, Math.ceil(cx + r));
  const y1 = Math.min(h - 1, Math.ceil(cy + r));
  const roiW = (x1 - x0 + 1);
  const roiH = (y1 - y0 + 1);
  if (roiW <= 2 || roiH <= 2) return null;

  const rr = r * r;
  const maxArea = Math.floor((Math.PI * rr) * maxAreaFrac);
  const roiN = roiW * roiH;

  // Reuse buffers across frames
  _ensureBlobBuffers(roiN);
  const grayData = _blobBuf.gray;
  const binData  = _blobBuf.bin;

  // Extract grayscale ROI, masking pixels outside the circle to white.
  for (let ry = 0; ry < roiH; ry++) {
    const rowOff = ry * roiW;
    const iy = y0 + ry;
    const dy = iy - cy;
    const dy2 = dy * dy;
    for (let rx = 0; rx < roiW; rx++) {
      const ix = x0 + rx;
      const dx = ix - cx;
      if (dx * dx + dy2 > rr) {
        grayData[rowOff + rx] = 255;
        continue;
      }
      const idx = ((iy * w) + ix) << 2;
      grayData[rowOff + rx] = (data[idx] * 77 + data[idx + 1] * 150 + data[idx + 2] * 29) >> 8;
    }
  }

  const roiGray = new CV.Image(roiW, roiH, grayData);
  const roiBin  = new CV.Image(roiW, roiH, binData);

  const kernelSize = Math.min(15, Math.max(2, Math.round(Math.min(roiW, roiH) / 20)));
  CV.adaptiveThreshold(roiGray, roiBin, kernelSize, 7);

  const contours = CV.findContours(roiBin, _blobBuf.border);

  let bestScore = Infinity;
  let bestX = 0, bestY = 0, bestArea = 0, bestIdx = -1;

  for (let ci = 0; ci < contours.length; ci++) {
    const contour = contours[ci];
    const n = contour.length;
    if (n < 3) continue;

    // Shoelace area + centroid sum
    let area = 0, sumX = 0, sumY = 0;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      area += contour[j].x * contour[i].y - contour[i].x * contour[j].y;
      sumX += contour[i].x;
      sumY += contour[i].y;
    }
    area = Math.abs(area) * 0.5;
    if (area < minArea || area > maxArea) continue;

    const bx = x0 + sumX / n;
    const by = y0 + sumY / n;

    const ddx = bx - cx;
    const ddy = by - cy;
    if (ddx * ddx + ddy * ddy > rr) continue;

    const ex = expected ? expected.x : cx;
    const ey = expected ? expected.y : cy;
    const dist = Math.hypot(bx - ex, by - ey);

    // Ring contrast sampling (precomputed cos/sin)
    const ringR = Math.max(4, Math.sqrt(area / Math.PI) * 1.8);
    let ringSum = 0;
    for (let i = 0; i < 8; i++) {
      const px = Math.max(0, Math.min(w - 1, Math.round(bx + _ringCos[i] * ringR)));
      const py = Math.max(0, Math.min(h - 1, Math.round(by + _ringSin[i] * ringR)));
      const idx = ((py * w) + px) << 2;
      ringSum += (data[idx] * 77 + data[idx + 1] * 150 + data[idx + 2] * 29) >> 8;
    }
    const ringMean = ringSum >> 3;
    const cIdx = ((Math.round(by) * w) + Math.round(bx)) << 2;
    const centerLuma = (data[cIdx] * 77 + data[cIdx + 1] * 150 + data[cIdx + 2] * 29) >> 8;
    const contrast = Math.abs(ringMean - centerLuma);

    const score = dist - contrast * 0.15 - Math.min(60, area) * 0.02;
    if (score < bestScore) {
      bestScore = score; bestX = bx; bestY = by; bestArea = area; bestIdx = ci;
    }
  }

  if (bestIdx < 0) return null;

  const pts = contours[bestIdx].map(p => ({ x: p.x + x0, y: p.y + y0 }));
  return { x: bestX, y: bestY, area: bestArea, contour: pts };
}

// Computes the 4 interior angles (radians) of a quad [c0,c1,c2,c3].
// Returns [a0, a1, a2, a3] or null. Sum is always exactly 2π.
export function _quadAngles(quad) {
  if (!quad || quad.length !== 4) return null;
  const angles = new Array(4);
  for (let i = 0; i < 4; i++) {
    const prev = quad[(i + 3) & 3];
    const curr = quad[i];
    const next = quad[(i + 1) & 3];
    const v1x = prev.x - curr.x, v1y = prev.y - curr.y;
    const v2x = next.x - curr.x, v2y = next.y - curr.y;
    const dot = v1x * v2x + v1y * v2y;
    const cross = v1x * v2y - v1y * v2x;
    angles[i] = Math.atan2(Math.abs(cross), dot);
  }
  return angles;
}

// Extracts raw geometry from a quad: edge lengths, heading, winding sign, center.
export function _quadGeometry(corners) {
  if (!corners || corners.length !== 4) return null;
  const L = new Array(4);
  let sa2 = 0;
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) & 3;
    L[i] = Math.hypot(corners[j].x - corners[i].x, corners[j].y - corners[i].y);
    sa2 += corners[i].x * corners[j].y - corners[j].x * corners[i].y;
  }
  return {
    lengths: L,
    heading: Math.atan2(corners[1].y - corners[0].y, corners[1].x - corners[0].x),
    sign: sa2 >= 0 ? 1 : -1,
    cx: (corners[0].x + corners[1].x + corners[2].x + corners[3].x) * 0.25,
    cy: (corners[0].y + corners[1].y + corners[2].y + corners[3].y) * 0.25,
  };
}

// Reconstructs a quad from filtered geometry parameters.
// All inputs (angles, lengths, heading, center) should already be filtered.
export function _reconstructQuad(filteredAngles, lengths, heading, sign, cx, cy) {
  if (!filteredAngles || filteredAngles.length !== 4) return null;

  let h = heading;
  const pts = [{ x: 0, y: 0 }];
  for (let i = 0; i < 3; i++) {
    const px = pts[i].x + lengths[i] * Math.cos(h);
    const py = pts[i].y + lengths[i] * Math.sin(h);
    pts.push({ x: px, y: py });
    h += sign * (Math.PI - filteredAngles[(i + 1) & 3]);
  }

  const ncx = (pts[0].x + pts[1].x + pts[2].x + pts[3].x) * 0.25;
  const ncy = (pts[0].y + pts[1].y + pts[2].y + pts[3].y) * 0.25;
  const dx = cx - ncx;
  const dy = cy - ncy;
  for (let i = 0; i < 4; i++) { pts[i].x += dx; pts[i].y += dy; }

  return pts;
}

// 1€ (one-euro) low-pass filter — adapts cutoff to signal speed.
// Reference: Casiez, Roussel, Vogel 2012.
export class OneEuroFilter {
  constructor({ minCutoff = 1.0, beta = 0.0, dCutoff = 1.0 } = {}) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
    this._xPrev = null;
    this._dxPrev = 0;
    this._tPrev = null;
  }

  reset() {
    this._xPrev = null;
    this._dxPrev = 0;
    this._tPrev = null;
  }

  filter(x, t) {
    if (this._tPrev == null || this._xPrev == null) {
      this._xPrev = x;
      this._tPrev = t;
      return x;
    }
    const dt = Math.max(1e-6, t - this._tPrev);
    this._tPrev = t;
    const rate = 1 / dt;

    const edx = (x - this._xPrev) * rate;
    const adx = _smoothingFactor(rate, this.dCutoff);
    const dx = adx * edx + (1 - adx) * this._dxPrev;
    this._dxPrev = dx;

    const cutoff = this.minCutoff + this.beta * Math.abs(dx);
    const ax = _smoothingFactor(rate, cutoff);
    const xFilt = ax * x + (1 - ax) * this._xPrev;
    this._xPrev = xFilt;
    return xFilt;
  }

  // Angle-aware variant: unwraps the input to avoid ±π discontinuities.
  filterAngle(x, t) {
    if (this._xPrev != null) {
      let d = x - this._xPrev;
      d -= Math.round(d / (2 * Math.PI)) * (2 * Math.PI);
      x = this._xPrev + d;
    }
    return this.filter(x, t);
  }
}

function _smoothingFactor(rate, cutoff) {
  const tau = 1 / (2 * Math.PI * cutoff);
  return 1 / (1 + tau * rate);
}

// Stops all tracks on a MediaStream (releases the camera).
export function stopCamera(stream) {
  if (stream) {
    stream.getTracks().forEach(track => track.stop());
  }
}

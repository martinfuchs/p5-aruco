// ─── Debug Drawing ───────────────────────────────────────────────────────────

// Rolling time-series graph for debug overlays.
export class DebugGraph {
  constructor(maxSamples = 300) {
    this.maxSamples = maxSamples;
    this.series = {}; // name → { color, samples: [{t, x, y}] }
  }

  addSeries(name, color) {
    if (!this.series[name]) {
      this.series[name] = { color, samples: [] };
    } else {
      this.series[name].color = color;
    }
  }

  push(name, t, x, y) {
    const s = this.series[name];
    if (!s) return;
    s.samples.push({ t, x, y });
    if (s.samples.length > this.maxSamples) {
      s.samples.splice(0, s.samples.length - this.maxSamples);
    }
  }

  draw(p, x, y, w, h) {
    const names = Object.keys(this.series);
    if (names.length === 0) return;

    const halfH = h * 0.5;
    const graphY_X = y;
    const graphY_Y = y + halfH;

    p.push();

    // Background
    p.noStroke();
    p.fill(0, 0, 0, 140);
    p.rect(x, y, w, h, 4);

    // Labels
    p.fill(255, 255, 255, 160);
    p.textSize(9);
    p.textAlign(p.LEFT, p.TOP);
    p.text('X', x + 3, graphY_X + 1);
    p.text('Y', x + 3, graphY_Y + 1);

    // Divider
    p.stroke(255, 255, 255, 40);
    p.strokeWeight(1);
    p.line(x, graphY_Y, x + w, graphY_Y);

    // Find global time range across all series
    let tMin = Infinity, tMax = -Infinity;
    for (const name of names) {
      const samps = this.series[name].samples;
      if (samps.length > 0) {
        tMin = Math.min(tMin, samps[0].t);
        tMax = Math.max(tMax, samps[samps.length - 1].t);
      }
    }
    if (!isFinite(tMin) || !isFinite(tMax) || tMax <= tMin) { p.pop(); return; }

    // Draw each series
    for (const name of names) {
      const { color, samples } = this.series[name];
      if (samples.length < 2) continue;

      // Auto-range per axis
      let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity;
      for (const s of samples) {
        if (isFinite(s.x)) { xMin = Math.min(xMin, s.x); xMax = Math.max(xMax, s.x); }
        if (isFinite(s.y)) { yMin = Math.min(yMin, s.y); yMax = Math.max(yMax, s.y); }
      }
      const xRange = (xMax - xMin) || 1;
      const yRange = (yMax - yMin) || 1;
      const pad = 3;
      const plotW = w - pad * 2;
      const plotH = halfH - pad * 2;

      p.stroke(...color);
      p.strokeWeight(1);
      p.noFill();

      // X graph
      p.beginShape();
      for (const s of samples) {
        const px = x + pad + ((s.t - tMin) / (tMax - tMin)) * plotW;
        const py = graphY_X + pad + (1 - (s.x - xMin) / xRange) * plotH;
        p.vertex(px, py);
      }
      p.endShape();

      // Y graph
      p.beginShape();
      for (const s of samples) {
        const px = x + pad + ((s.t - tMin) / (tMax - tMin)) * plotW;
        const py = graphY_Y + pad + (1 - (s.y - yMin) / yRange) * plotH;
        p.vertex(px, py);
      }
      p.endShape();
    }

    // Legend
    p.textSize(8);
    p.textAlign(p.RIGHT, p.TOP);
    let lx = x + w - 4;
    for (const name of names) {
      const c = this.series[name].color;
      p.fill(...c);
      p.noStroke();
      p.text(name, lx, y + 2);
      lx -= p.textWidth(name) + 10;
    }

    p.pop();
  }
}

// CSV logger for debug data — records samples and downloads as file.
export class DebugLogger {
  constructor() {
    this.recording = false;
    this._rows = [];
    this._columns = null;
  }

  start() {
    this._rows = [];
    this._columns = null;
    this.recording = true;
  }

  stop() { this.recording = false; }

  push(obj) {
    if (!this.recording) return;
    if (!this._columns) this._columns = Object.keys(obj);
    this._rows.push(obj);
  }

  download(filename = 'debug-log.csv') {
    if (this._rows.length === 0 || !this._columns) return;
    const cols = this._columns;
    const lines = [cols.join(',')];
    for (const row of this._rows) {
      lines.push(cols.map(c => {
        const v = row[c];
        return (v != null && isFinite(v)) ? v : '';
      }).join(','));
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  get sampleCount() { return this._rows.length; }
}

// Renders visual debug overlays (marker outlines, board quads, blob indicators,
// status panel, and AR projection debug lines).
export class DebugDraw {
  constructor(p5Instance) {
    this._p = p5Instance;
  }
  
  // Draws all debug overlays (markers, board, blob, angles).
  drawAll(options = {}) {
    const { markerData, board, blobDebug = null, angleDebug = null, scale = { x: 1, y: 1 } } = options;
    if (markerData && markerData.markers) this.drawMarkers(markerData.markers, scale);
    if (board) this.drawBoard(board, scale);
    if (blobDebug) this.drawBlob(blobDebug, scale);
    if (angleDebug) this.drawAngles(angleDebug, scale);
  }

  // Draws red outlines, green origin squares, and blue ID labels for each marker.
  drawMarkers(markers, scale = { x: 1, y: 1 }) {
    const p = this._p;
    
    for (const marker of markers) {
      if (!marker.corners || marker.corners.length !== 4) continue;
      
      const corners = marker.corners.map(c => ({
        x: c.x * scale.x,
        y: c.y * scale.y
      }));
      
      // Red outline
      p.stroke(255, 0, 0);
      p.strokeWeight(3);
      p.noFill();
      p.beginShape();
      for (const c of corners) {
        p.vertex(c.x, c.y);
      }
      p.endShape(p.CLOSE);
      
      // Green origin square
      p.stroke(0, 255, 0);
      p.strokeWeight(2);
      p.noFill();
      p.rectMode(p.CENTER);
      p.rect(corners[0].x, corners[0].y, 8, 8);
      
      // Blue ID
      p.stroke(0, 0, 255);
      p.strokeWeight(1);
      p.fill(0, 0, 255);
      p.textSize(14);
      p.textAlign(p.LEFT, p.BOTTOM);
      const minX = Math.min(...corners.map(c => c.x));
      const minY = Math.min(...corners.map(c => c.y));
      p.text(marker.id, minX, minY);
    }
  }
  
  // Draws yellow quad outline for the detected board.
  drawBoard(board, scale = { x: 1, y: 1 }) {
    const p = this._p;
    const corners = board && board.boardCorners;
    if (!corners || corners.length !== 4 || !corners.every(c => c)) return;

    p.stroke(255, 255, 0, 220);
    p.strokeWeight(4);
    p.noFill();
    p.beginShape();
    for (const c of corners) {
      p.vertex(c.x * scale.x, c.y * scale.y);
    }
    p.endShape(p.CLOSE);
  }

  // Draws blob fallback overlay: search circle, CV contour outline, centroid, and area label.
  drawBlob(blobDebug, scale = { x: 1, y: 1 }) {
    const p = this._p;
    const sc = blobDebug?.searchCenter;
    const r = blobDebug?.searchRadius;
    if (!sc || !isFinite(sc.x) || !isFinite(sc.y) || !isFinite(r) || r <= 0) return;

    const isFallback = !!blobDebug.usedFallback;
    const accentColor = isFallback ? p.color(255, 140, 0, 200) : p.color(0, 200, 255, 180);

    const cx = sc.x * scale.x;
    const cy = sc.y * scale.y;
    const rr = r * Math.max(scale.x, scale.y);

    // Search circle (dashed if canvas2d context available)
    p.noFill();
    p.stroke(accentColor);
    p.strokeWeight(1.5);
    const ctx = p.drawingContext;
    if (ctx && typeof ctx.setLineDash === 'function') ctx.setLineDash([6, 4]);
    p.ellipse(cx, cy, rr * 2, rr * 2);
    if (ctx && typeof ctx.setLineDash === 'function') ctx.setLineDash([]);

    // CV contour outline
    const contour = blobDebug.contour;
    if (contour && contour.length > 2) {
      p.stroke(isFallback ? p.color(255, 180, 60, 240) : p.color(0, 255, 200, 240));
      p.strokeWeight(2);
      p.fill(isFallback ? p.color(255, 140, 0, 50) : p.color(0, 200, 255, 40));
      p.beginShape();
      for (const pt of contour) {
        p.vertex(pt.x * scale.x, pt.y * scale.y);
      }
      p.endShape(p.CLOSE);
    }

    // Blob centroid
    const bp = blobDebug.blobPos;
    if (bp && isFinite(bp.x) && isFinite(bp.y)) {
      const bx = bp.x * scale.x;
      const by = bp.y * scale.y;

      // Crosshair
      p.stroke(accentColor);
      p.strokeWeight(1.5);
      p.line(bx - 8, by, bx + 8, by);
      p.line(bx, by - 8, bx, by + 8);

      // Centroid dot
      p.noStroke();
      p.fill(isFallback ? p.color(255, 180, 60, 230) : p.color(0, 255, 200, 230));
      p.ellipse(bx, by, 7, 7);

      // Area label
      const area = blobDebug.area;
      if (typeof area === 'number' && area > 0) {
        p.fill(255, 255, 255, 200);
        p.noStroke();
        p.textSize(9);
        p.textAlign(p.LEFT, p.TOP);
        const label = `${Math.round(area)}px²` + (isFallback ? ' (fb)' : '');
        p.text(label, bx + 10, by - 4);
      }
    }
  }
  
  // Draws filtered interior angles at each quad corner with arc + degree label,
  // plus the reconstructed quad (same edges, smoothed angles).
  drawAngles(angleDebug, scale = { x: 1, y: 1 }) {
    const p = this._p;
    const { corners, filtered, reconstructed } = angleDebug || {};
    if (!corners || corners.length !== 4 || !filtered || filtered.length !== 4) return;

    // --- Reconstructed quad (cyan, semi-transparent) ---
    if (reconstructed && reconstructed.length === 4) {
      p.stroke(0, 255, 220, 200);
      p.strokeWeight(2.5);
      p.noFill();
      p.beginShape();
      for (const c of reconstructed) {
        p.vertex(c.x * scale.x, c.y * scale.y);
      }
      p.endShape(p.CLOSE);

      // Corner dots on reconstructed quad
      p.noStroke();
      p.fill(0, 255, 220, 200);
      for (const c of reconstructed) {
        p.ellipse(c.x * scale.x, c.y * scale.y, 6, 6);
      }
    }

    // --- Angle arcs + labels at original corners ---
    const DEG = 180 / Math.PI;
    const colors = [
      [255, 100, 100], [100, 255, 100],
      [100, 100, 255], [255, 255, 100]
    ];
    const arcR = 18;

    for (let i = 0; i < 4; i++) {
      const prev = corners[(i + 3) & 3];
      const curr = corners[i];
      const next = corners[(i + 1) & 3];
      const cx = curr.x * scale.x;
      const cy = curr.y * scale.y;

      const a1 = Math.atan2((prev.y - curr.y) * scale.y, (prev.x - curr.x) * scale.x);
      const a2 = Math.atan2((next.y - curr.y) * scale.y, (next.x - curr.x) * scale.x);

      let start = a1, sweep = a2 - a1;
      if (sweep < 0) sweep += 2 * Math.PI;
      if (sweep > Math.PI) {
        start = a2;
        sweep = 2 * Math.PI - sweep;
      }

      const col = colors[i];
      p.noFill();
      p.stroke(col[0], col[1], col[2], 200);
      p.strokeWeight(2);
      p.arc(cx, cy, arcR * 2, arcR * 2, start, start + sweep);

      const mid = start + sweep * 0.5;
      const lx = cx + Math.cos(mid) * (arcR + 12);
      const ly = cy + Math.sin(mid) * (arcR + 12);
      const filtDeg = filtered[i] * DEG;
      p.noStroke();
      p.fill(col[0], col[1], col[2], 230);
      p.textSize(9);
      p.textAlign(p.CENTER, p.CENTER);
      p.text(filtDeg.toFixed(1) + '°', lx, ly);
    }
  }

  // Draws the status panel (FPS, motion, tracking state, resolution info).
  drawStatusPanel(options = {}) {
    const p = this._p;
    const {
      x = 0, y = 0,
      fps = null, motion = null,
      isTracking = false, errorMsg = null,
      markerData = null, board = null,
      videoSize = { width: 0, height: 0 },
      captureRequest = null,
      processSize = { width: 0, height: 0 },
      sceneInit = null
    } = options;

    const textX = x; // x = right edge of the overlay block
    const fontSize = 10;
    const lineH = 14;
    const bgPadX = 6;
    const bgPadY = 3;

    p.textSize(fontSize);
    p.textAlign(p.RIGHT, p.TOP);

    const drawLine = (txt, color = [255, 255, 255]) => {
      const s = String(txt);
      const w = p.textWidth(s);
      const rectW = w + bgPadX * 2;
      const rectH = fontSize + bgPadY * 2;
      const rx = textX - rectW;
      const ry = py - 1;

      p.noStroke();
      p.fill(0, 0, 0, 160);
      p.rect(rx, ry, rectW, rectH, 4);

      p.fill(...color);
      p.text(s, textX - bgPadX, py);

      py += lineH;
    };

    let py = y;

    const fpsValue = (typeof fps === 'number' && isFinite(fps)) ? fps : (typeof p.frameRate === 'function' ? p.frameRate() : null);
    if (fpsValue != null && isFinite(fpsValue)) {
      drawLine('FPS: ' + fpsValue.toFixed(1), [200, 200, 200]);
    }
    if (typeof motion === 'number' && isFinite(motion)) {
      drawLine('Motion: ' + motion.toFixed(3), [200, 200, 200]);
    }
    
    let statusText = (isTracking ? 'Tracking' : (errorMsg ? 'Error' : 'Initializing...'));
    let statusColor =
      isTracking ? [100, 255, 100] :
      errorMsg ? [255, 100, 100] :
      [255, 255, 100];

    if (sceneInit && sceneInit.enabled && !sceneInit.ready) {
      const st = sceneInit.state || 'init';
      statusText = `Init (${st})`;
      statusColor = [255, 220, 120];
    }

    drawLine('Status: ' + statusText, statusColor);

    const visible = !!(board && board.isVisible);
    const label = (board && typeof board.markerId === 'number') ? 'Target' : 'Board';
    drawLine(
      `${label}: ${visible ? 'visible' : 'not detected'}`,
      visible ? [0, 255, 0] : [255, 100, 100]
    );

    const markerCount = markerData?.markers?.length || 0;
    drawLine('Markers: ' + markerCount + ' detected', [255, 255, 255]);
    
    const ids = board && typeof board.getMarkerIds === 'function' ? board.getMarkerIds() : null;
    const idText = ids && ids.length ? ids.join(', ') : 'n/a';
    drawLine('IDs: ' + idText, [255, 255, 255]);
    
    drawLine('Video: ' + videoSize.width + 'x' + videoSize.height, [255, 255, 255]);
    
    const crw = captureRequest && isFinite(captureRequest.width) ? Math.round(captureRequest.width) : null;
    const crh = captureRequest && isFinite(captureRequest.height) ? Math.round(captureRequest.height) : null;
    drawLine('Cap req: ' + (crw && crh ? `${crw}x${crh}` : 'n/a'), [255, 255, 255]);

    drawLine('Proc: ' + processSize.width + 'x' + processSize.height, [255, 255, 255]);
  }
  
  // Draws AR projection debug overlay (board quad, vanishing lines, VP indicators).
  drawARProjectionOverlay(transform, options = {}) {
    const p = this._p;
    const { show = true } = options;
    if (!show || !transform || !transform._corners || transform._corners.length !== 4) return;

    const [tl, tr, br, bl] = transform._corners;

    const drawExtendedLine = (p1, p2) => {
      const dx = p2.x - p1.x;
      const dy = p2.y - p1.y;
      const x1 = p1.x - dx * 2;
      const y1 = p1.y - dy * 2;
      const x2 = p2.x + dx * 2;
      const y2 = p2.y + dy * 2;
      p.line(x1, y1, x2, y2);
    };

    const drawClippedRayToScreen = (x0, y0, x1, y1) => {
      const dx = x1 - x0;
      const dy = y1 - y0;
      const len = Math.hypot(dx, dy);
      if (!isFinite(len) || len < 1e-6) return;
      const ux = dx / len;
      const uy = dy / len;

      const candidates = [];
      if (Math.abs(ux) > 1e-6) {
        candidates.push((0 - x0) / ux);
        candidates.push(((p.width - 1) - x0) / ux);
      }
      if (Math.abs(uy) > 1e-6) {
        candidates.push((0 - y0) / uy);
        candidates.push(((p.height - 1) - y0) / uy);
      }
      const tHit = candidates.filter(t => isFinite(t) && t > 0).sort((a, b) => a - b)[0];
      if (!tHit) return;
      p.line(x0, y0, x0 + ux * tHit, y0 + uy * tHit);
    };

    p.push();

    // True detected quad (thick YELLOW)
    p.stroke(255, 255, 0, 255);
    p.strokeWeight(6);
    p.noFill();
    p.beginShape();
    p.vertex(tl.x, tl.y);
    p.vertex(tr.x, tr.y);
    p.vertex(br.x, br.y);
    p.vertex(bl.x, bl.y);
    p.endShape(p.CLOSE);

    p.stroke(0, 255, 255, 140);
    p.strokeWeight(2);
    drawExtendedLine(tl, tr);
    drawExtendedLine(bl, br);

    p.stroke(255, 0, 255, 140);
    p.strokeWeight(2);
    drawExtendedLine(tl, bl);
    drawExtendedLine(tr, br);

    // Average VP ray from board center (always final VP)
    const cx = (transform.center && isFinite(transform.center.x)) ? transform.center.x : (tl.x + tr.x + br.x + bl.x) / 4;
    const cy = (transform.center && isFinite(transform.center.y)) ? transform.center.y : (tl.y + tr.y + br.y + bl.y) / 4;

    p.stroke(255, 255, 255, 200);
    p.strokeWeight(2);
    p.line(cx - 6, cy, cx + 6, cy);
    p.line(cx, cy - 6, cx, cy + 6);

    if (transform._horizVP) {
      p.stroke(0, 255, 255, 200);
      p.strokeWeight(4);
      drawClippedRayToScreen(cx, cy, transform._horizVP.x, transform._horizVP.y);

      p.fill(0, 255, 255);
      p.noStroke();
      p.ellipse(transform._horizVP.x, transform._horizVP.y, 15, 15);
      p.stroke(0, 255, 255);
      p.noFill();
      p.ellipse(transform._horizVP.x, transform._horizVP.y, 25, 25);
    }
    if (transform._vertVP) {
      p.stroke(255, 0, 255, 200);
      p.strokeWeight(4);
      drawClippedRayToScreen(cx, cy, transform._vertVP.x, transform._vertVP.y);

      p.fill(255, 0, 255);
      p.noStroke();
      p.ellipse(transform._vertVP.x, transform._vertVP.y, 15, 15);
      p.stroke(255, 0, 255);
      p.noFill();
      p.ellipse(transform._vertVP.x, transform._vertVP.y, 25, 25);
    }

    p.pop();
  }
}

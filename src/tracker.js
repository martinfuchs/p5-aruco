// ─── Marker Tracker ──────────────────────────────────────────────────────────

// Vendored ESM of js-aruco2 (avoids CJS interop issues in IIFE builds)
import { AR } from './vendor/aruco.js';
import { registerDictionary } from './dictionary.js';

// Captures camera frames, runs ArUco detection, and fires callbacks.
export class MarkerTracker {
  constructor(options = {}) {
    if (!AR || !AR.Detector) {
      throw new Error('Failed to load js-aruco2. AR.Detector not available.');
    }
    
    // Register dictionary (optionally limited to specific marker IDs for speed)
    const markerIds = options.markerIds || null;
    const dictionary = registerDictionary(AR, markerIds);
    this._idMap = markerIds ? AR.DICTIONARIES['ARUCO_4X4_CUSTOM']._idMap : null;

    const maxHammingDistance = options.maxHammingDistance || 3;
    
    try {
      this.detector = new AR.Detector({
        dictionaryName: dictionary,
        maxHammingDistance: maxHammingDistance
      });
      
      if (markerIds) {
        console.log(`Using custom dictionary with ${markerIds.length} markers: [${markerIds.join(', ')}]`);
      }
    } catch (err) {
      console.error('Error creating Detector:', err);
      throw new Error(`Failed to instantiate AR.Detector: ${err.message}`);
    }
    
    this.canvas = null;
    this.context = null;
    this.isTracking = false;
    this.animationFrameId = null;
    this._videoElement = null;
    this._videoFrameHandle = null;
    this._lastVideoTime = -1;

    this.processWidth = options.processWidth || 1280;
    this.processHeight = options.processHeight || 720;
    this._squareProcess = (this.processWidth === this.processHeight);
    this._useVideoFrameCallback = options.useVideoFrameCallback ?? true;
    this.mirror = options.mirror ?? false;
    this.onMarkersDetected = options.onMarkersDetected || null;
    this._aspectInitialized = false;
  }

  // Creates the offscreen canvas used for video-frame processing.
  initCanvas() {
    this.canvas = document.createElement('canvas');
    this.canvas.width = this.processWidth;
    this.canvas.height = this.processHeight;
    this.context = this.canvas.getContext('2d', { willReadFrequently: true });
  }

  // Starts the detection loop (prefers requestVideoFrameCallback, falls back to RAF).
  start(videoElement) {
    if (this.isTracking) {
      this.stop();
    }

    if (!this.canvas) {
      this.initCanvas();
    }

    this.isTracking = true;
    this._videoElement = videoElement;
    this._lastVideoTime = -1;

    // Prefer requestVideoFrameCallback when available (process only when a new frame arrives).
    const useRvfc = !!(this._useVideoFrameCallback && videoElement && typeof videoElement.requestVideoFrameCallback === 'function');
    if (useRvfc) {
      const cb = () => {
        if (!this.isTracking) return;
        this._tick(videoElement);
        try {
          this._videoFrameHandle = videoElement.requestVideoFrameCallback(cb);
        } catch {
          // fallback to RAF loop
          this._videoFrameHandle = null;
          this.track(videoElement);
        }
      };
      try {
        this._videoFrameHandle = videoElement.requestVideoFrameCallback(cb);
      } catch {
        this._videoFrameHandle = null;
        this.track(videoElement);
      }
      return;
    }

    this.track(videoElement);
  }

  // Stops tracking and cancels the detection loop.
  stop() {
    this.isTracking = false;
    if (this.animationFrameId) {
      cancelAnimationFrame(this.animationFrameId);
      this.animationFrameId = null;
    }
    try {
      const v = this._videoElement;
      const h = this._videoFrameHandle;
      if (v && h != null && typeof v.cancelVideoFrameCallback === 'function') {
        v.cancelVideoFrameCallback(h);
      }
    } catch {}
    this._videoFrameHandle = null;
    this._videoElement = null;
    this._lastVideoTime = -1;
  }

  // RAF-based tracking fallback when requestVideoFrameCallback is unavailable.
  track(videoElement) {
    if (!this.isTracking) return;

    this._tick(videoElement);

    this.animationFrameId = requestAnimationFrame(() => this.track(videoElement));
  }

  // Processes a single frame: snapshot → detect → callback.
  // Skips if no new video frame is available.
  _tick(videoElement) {
    if (!this.isTracking) return;
    if (videoElement.readyState !== videoElement.HAVE_ENOUGH_DATA) return;
    try {
      const ct = videoElement.currentTime;
      if (typeof ct === 'number' && isFinite(ct)) {
        if (ct === this._lastVideoTime) return;
        this._lastVideoTime = ct;
      }
    } catch {}

    this.snapshot(videoElement);

    const imageData = this.context.getImageData(0, 0, this.canvas.width, this.canvas.height);

    let markers = [];
    try {
      markers = this.detector.detect(imageData) || [];
      // Remap indices to original IDs when using a custom dictionary
      if (this._idMap && markers.length > 0) {
        markers = markers.map(m => ({
          ...m,
          id: this._idMap[m.id] !== undefined ? this._idMap[m.id] : m.id
        }));
      }
    } catch (err) {
      console.error('Marker detection error:', err);
      markers = [];
    }

    if (this.mirror) {
      const cw = this.canvas.width;
      for (const m of markers) {
        if (m.corners) {
          for (const c of m.corners) c.x = cw - c.x;
          m.corners.reverse();
        }
      }
      const ctx = this.context;
      ctx.save();
      ctx.scale(-1, 1);
      ctx.drawImage(this.canvas, -cw, 0);
      ctx.restore();
    }

    if (this.onMarkersDetected) {
      this.onMarkersDetected(markers, imageData);
    }
  }

  // Draws the current video frame into the processing canvas.
  // On first frame, auto-adjusts canvas to match video aspect ratio (or center-crops for square mode).
  snapshot(videoElement) {
    const srcWidth = videoElement.videoWidth || videoElement.width;
    const srcHeight = videoElement.videoHeight || videoElement.height;

    if (this._squareProcess && srcWidth > 0 && srcHeight > 0) {
      if (!this._aspectInitialized) {
        this.canvas.width = this.processWidth;
        this.canvas.height = this.processHeight;
        this._aspectInitialized = true;
      }

      const cropSize = Math.min(srcWidth, srcHeight);
      const sx = (srcWidth - cropSize) * 0.5;
      const sy = (srcHeight - cropSize) * 0.5;
      this.context.drawImage(
        videoElement,
        sx,
        sy,
        cropSize,
        cropSize,
        0,
        0,
        this.canvas.width,
        this.canvas.height
      );
      return;
    }
    
    if (!this._aspectInitialized && srcWidth > 0 && srcHeight > 0) {
      const srcAspect = srcWidth / srcHeight;
      this.canvas.width = Math.round(this.processHeight * srcAspect);
      this.canvas.height = this.processHeight;
      
      this.processWidth = this.canvas.width;
      this._aspectInitialized = true;
      
      console.log('Processing canvas adjusted to:', this.canvas.width, 'x', this.canvas.height);
    }
    
    this.context.drawImage(videoElement, 0, 0, this.canvas.width, this.canvas.height);
  }

  // Returns the processing canvas dimensions.
  getCanvasSize() {
    return { width: this.processWidth, height: this.processHeight };
  }

}

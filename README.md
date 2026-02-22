# p5.aruco.js

ArUco AR tracking addon for p5.js, built on [js-aruco2](https://github.com/nicknqt/js-aruco2). Detects an ArUco 4×4 marker, estimates camera pose via homography, and lets you draw 3D content locked to the marker.

Follows the [p5.js addon library pattern](https://p5js.org/contribute/creating_libraries/)

## Features

- Single or multi-marker ArUco tracking (4×4 dictionary, IDs 0–49)
- Perspective-correct 3D pose from homography + vanishing-point focal estimation
- Adaptive smoothing — locked tight when static, responsive when moving
- Blob fallback (tracks a dark feature inside the marker when ArUco is briefly lost)
- Scene initialization (requires marker close-up to learn focal length before rendering)

## Usage

Grab `p5.aruco.js` from the `dist/` folder and drop it into your project. Load it after p5.js:

```html
<script src="libraries/p5.min.js"></script>
<script src="libraries/p5.aruco.js"></script>
<script src="sketch.js"></script>
```

```javascript
let ar;

function setup() {
  createCanvas(windowWidth, windowHeight, WEBGL);
  ar = initAR({ videoBackground: 'canvas' });
}

function draw() {
  if (ar.beginARScene()) {
    // Origin at marker center, ±100 units, +Z toward camera
    fill(220, 60, 60);
    translate(0, 0, 25);
    box(50);
  }
  ar.endARScene();
}
```

## Marker

The example uses marker **42** from the ArUco 4×4 dictionary. Print this or display it on a screen:

<p align="center">
  <img src="assets/marker-42.svg" width="200" alt="ArUco 4x4 marker ID 42"/>
</p>

The default marker ID is **42**, which has prominent blobs in the center — ideal for the blob fallback. Other IDs work fine; set `singleMarkerId` in the config.

Generate markers at [chev.me/arucogen](https://chev.me/arucogen/) — select **4×4 (50, 100, 250, or 1000)**.

## Coordinate System

After `beginARScene()`:
- **Origin** at marker center
- **X** right, **Y** down, **Z** up (out of marker, toward camera)
- Marker surface is ~200×200 units

## Configuration

`initAR(options)` merges your options with sensible defaults:

```javascript
ar = initAR({
  videoBackground: 'canvas',     // 'canvas' | 'none'
  cameraFit: 'cover',           // 'cover' | 'contain'
  fullscreenOnTap: true,        // auto fullscreen on mobile tap
  showDebug: false,
  showVersion: false,            // version label in bottom-right
  detectionConfig: {
    singleMarker: true,          // true → only singleMarkerId | false → any 4x4_50 marker
    singleMarkerId: 60,          // tracked marker ID when singleMarker is true
    processWidth: 480,
    processHeight: 480,
    camera: { captureWidth: 720, captureHeight: 720, frameRate: 30, preferWideAngle: true },
    blobFallback: { enabled: true, radiusScale: 0.8 },
    sceneInit: { enabled: true, learnMs: 1200 }
  }
});
```

**`singleMarker: true`** (default) — Only the marker defined by `singleMarkerId` is detected. Uses a minimal one-marker dictionary, which is faster and avoids false positives.

**`singleMarker: false`** — Any marker from the ArUco 4×4_50 dictionary (IDs 0–49) is detected. The board locks onto whichever marker is currently visible.

Runtime updates:

```javascript
ar.setDetectionConfig({ singleMarkerId: 42 });
ar.setViewConfig({ cameraFit: 'contain', zoom: 1.2 });
```

## Development Quick Start

```bash
npm install
npm run dev
```

Open https://localhost:5173 — point the camera at an ArUco 4×4 marker (ID 42 in the example).

## Pipeline

```
┌─────────────────────────────────────────────────────────────┐
│  Camera                                                     │
│  getUserMedia → video frames (720×720 @ 30fps)              │
└──────────────────────────┬──────────────────────────────────┘
                           │
                           ▼
┌─────────────────────────────────────────────────────────────┐
│  Tracker  (tracker.js)                                      │
│  Downscale to 480×480 → ArUco 4×4 detection → marker        │
│  corners (4 points in image space)                          │
└──────────────────────────┬──────────────────────────────────┘
                           │
              ┌────────────┴────────────┐
              │ marker found?           │
              │                         │
           ┌──┴──┐                  ┌───┴───┐
           │ yes │                  │  no   │
           └──┬──┘                  └───┬───┘
              │                         │
              ▼                         ▼
┌───────────────────────┐  ┌─────────────────────────┐
│  Board  (board.js)    │  │  Blob Fallback          │
│  Lock onto marker ID, │  │  Track dark feature     │
│  emit board corners   │  │  inside last known quad  │
└───────────┬───────────┘  │  to bridge brief losses  │
            │              └────────────┬────────────┘
            └────────────┬──────────────┘
                         │ raw corners (4 points)
                         ▼
┌─────────────────────────────────────────────────────────────┐
│  Adaptive Smoothing  (session.js)                           │
│                                                             │
│  Raw corners → quad geometry (angles, edges, heading, center)│
│                                                             │
│  ┌─ Angles ──────── 1€ filter (fixed cutoff, 0.3·sf) ────┐ │
│  ├─ Edges ───────── 1€ filter (gated + beta=0.5) ────────┤ │
│  ├─ Heading ─────── 1€ filter (gated, beta=0) ───────────┤ │
│  └─ Center ──────── 1€ filter (speed-adaptive, β=1.5) ───┘ │
│                                                             │
│  Gate signal: angleDelta (raw frame-to-frame angle change)  │
│  → asymmetric EMA → shapeCutoff (locked ↔ responsive)      │
│                                                             │
│  Smoothed geometry → reconstructed quad (4 corners)         │
└──────────────────────────┬──────────────────────────────────┘
                           │
                           ▼
┌─────────────────────────────────────────────────────────────┐
│  Projection  (projection.js)                                │
│                                                             │
│  1. Vanishing points from smoothed quad edge pairs          │
│  2. Focal length from orthogonal VP constraint              │
│  3. Homography (DLT) → rotation R + translation t           │
│  4. Apply to p5 camera matrix → 3D scene is locked to marker│
└──────────────────────────┬──────────────────────────────────┘
                           │
                           ▼
┌─────────────────────────────────────────────────────────────┐
│  Render  (your sketch.js)                                   │
│  beginARScene() → draw 3D content → endARScene()            │
│  + debug overlays (corners, angles, VP lines, status panel) │
└─────────────────────────────────────────────────────────────┘
```

### Scene Initialization States

Before AR rendering begins, the library optionally walks through a calibration sequence to learn the camera's focal length from close-up marker views:

| State | Description |
|---|---|
| `waiting_marker` | No marker visible yet — prompting user to show marker |
| `move_closer` | Marker detected but too small — user needs to bring it closer |
| `calibrating` | Marker is close enough — collecting VP samples to estimate focal length |
| `ready` | Focal length locked — AR scene renders normally |

The calibration takes ~1 second once the marker fills enough of the frame. After that, the focal estimate is locked and the full pipeline runs every frame.

## HTTPS for Mobile

Mobile browsers require HTTPS for camera access. The dev server uses `@vitejs/plugin-basic-ssl` to serve over HTTPS automatically. Accept the self-signed certificate warning in the browser.

## Build

```bash
npm run build
```

Outputs `dist/p5.aruco.js` — a self-contained IIFE script (js-aruco2 bundled in). Load it via `<script>` tag like any p5.js addon library.


## Project Structure

```
src/
  index.js        — Addon entry (attaches initAR to p5.prototype)
  version.js      — Library version constant
  dictionary.js   — ArUco 4x4 codes + dictionary registration
  utils.js        — Geometry helpers, blob detection, stopCamera
  board.js        — SingleMarkerBoard
  tracker.js      — Camera → ArUco detection loop
  projection.js   — Homography → 3D pose (DLT + R|t decomposition)
  debug.js        — Visual debug overlays
  session.js      — AR session orchestrator
examples/
  basic/sketch.js — Minimal working example
assets/
  marker-42.svg   — Printable ArUco marker (ID 42)
dist/
  p5.aruco.js     — Built library (IIFE, self-contained)
```
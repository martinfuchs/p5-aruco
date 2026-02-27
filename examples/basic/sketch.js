// p5.aruco.js — Minimal example
//
// HTML setup:
//   <script src="p5.min.js"></script>                                                                                      
//   <script src="p5.aruco.js"></script>
//   <script src="sketch.js"></script>

let ar;

function setup() {
  createCanvas(windowWidth, windowHeight, WEBGL);
  ar = initAR({                                                                           
    videoBackground: 'canvas',
    showDebug: true,
    showVersion: true,
    mirrorDisplay: false,
    cornerRefine: {
      mode: 'subPix',
      subpixWin: 7,      // bigger search window (default is small)
      subpixIters: 12,   // more convergence steps
      subpixEps: 0.01,   // tighter convergence threshold
      maxMovePx: 7,      // allow refinement to move farther if needed
      minSizePx: 18      // only refine when marker big enough
    },
    detectionConfig: {
      singleMarker: true,
      singleMarkerId: 42,
    }
  });
}

function draw() {
  const ok = ar.beginARScene();

  if (ok) {
    // Coordinate system:
    //   Origin (0,0,0) at marker center
    //   X right, Y down, Z up (toward camera)
    //   Marker surface ~200x200 units

    // Floor grid
    push();
    stroke(100, 200, 100, 100);
    strokeWeight(1);
    const gridSize = 200;
    const gridStep = 50;
    for (let y = -gridSize / 2; y <= gridSize / 2; y += gridStep) {
      line(-gridSize / 2, y, 0, gridSize / 2, y, 0);
    }
    for (let x = -gridSize / 2; x <= gridSize / 2; x += gridStep) {
      line(x, -gridSize / 2, 0, x, gridSize / 2, 0);
    }

    stroke(255, 140, 0);
    strokeWeight(8);
    noFill();
    beginShape();
    vertex(-100, -100, 0);
    vertex(100, -100, 0);
    vertex(100, 100, 0);
    vertex(-100, 100, 0);
    endShape(CLOSE);
    pop();

    // Demo columns
    push(); translate(-50, -50, 200); fill(220, 60, 60);  stroke(0); box(50, 50, 400); pop();
    push(); translate(50, -50, 150);  fill(60, 220, 60);  stroke(0); box(40, 40, 300); pop();
    push(); translate(50, 50, 200);   fill(60, 60, 220);  stroke(0); box(50, 50, 400); pop();
    push(); translate(-50, 50, 100);  fill(220, 220, 60); stroke(0); box(30, 30, 200); pop();
    push(); translate(0, 0, 300);     fill(255, 150, 50); stroke(0); box(40, 40, 600); pop();
  }

  ar.endARScene();
}

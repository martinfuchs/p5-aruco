// ─── Single Marker Board ─────────────────────────────────────────────────────

// Tracks a single ArUco marker as a full board quad.
// When markerId is null, accepts the first detected marker (multi-marker mode).
export class SingleMarkerBoard {
  constructor(config) {
    this.markerId = config.markerId;       // null → accept any marker
    this.detectedId = null;                // ID of the currently tracked marker
    this.boardCorners = null;
    this.isVisible = false;
    this.visibleMarkerCount = 0;
  }

  // Updates board state from detected markers.
  // When markerId is set, only that ID is accepted.
  // When markerId is null, the first valid marker in the list is used.
  update(markers) {
    const list = markers || [];
    const marker = this.markerId != null
      ? list.find(m => m && m.id === this.markerId && m.corners && m.corners.length === 4)
      : list.find(m => m && m.corners && m.corners.length === 4);
    if (marker) {
      const quad = marker.corners.map(p => ({ x: p.x, y: p.y }));
      this.detectedId = marker.id;
      this.boardCorners = quad;
      this.isVisible = true;
      this.visibleMarkerCount = 1;
      return quad;
    }
    this.detectedId = null;
    this.boardCorners = null;
    this.isVisible = false;
    this.visibleMarkerCount = 0;
    return null;
  }

  // Returns all marker IDs used by this board.
  getMarkerIds() {
    return this.markerId != null ? [this.markerId] : [];
  }
}

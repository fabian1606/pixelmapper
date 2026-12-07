/**
 * Selection frame (Figma-style) of the 2D editor: the box around every
 * selected fixture, with eight handles. Dragging a handle spreads or
 * squeezes the fixtures' *positions* towards the opposite edge / corner;
 * fixture sizes and rotations stay as they are.
 *
 * Pure geometry in canvas world pixels of the current face (no DOM, no
 * store): the editor builds the frame from the fixtures' canvas points and
 * footprints, and maps each fixture's start point through `scalePoint`.
 */

// ── Types ───────────────────────────────────────────────────────────────────

/** Axis-aligned box in canvas world pixels. */
export interface Box {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** A point in canvas world pixels. */
export interface FramePoint {
  x: number;
  y: number;
}

/** The eight frame handles: edges (n, e, s, w) and corners. */
export type FrameHandle = 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'nw';

/** Every handle, corners first (they win where handles overlap on a tiny frame). */
export const FRAME_HANDLES: readonly FrameHandle[] = ['nw', 'ne', 'se', 'sw', 'n', 'e', 's', 'w'];

/** The frame of a selection. */
export interface SelectionFrame {
  /** Box around the fixtures' footprints (what is drawn). */
  outer: Box;
  /** Box around the fixtures' centres (what the scaling maps). */
  centres: Box;
}

/** A running handle drag: anchor and per-axis scale of the centres. */
export interface FrameScale {
  /** Fixed point of the scaling (centre box, canvas world px). */
  anchor: FramePoint;
  /** Scale factors (1 = unchanged; 0 = every centre on the anchor line). */
  sx: number;
  sy: number;
}

// ── Building the frame ──────────────────────────────────────────────────────

/** An empty box that `growBox` widens. */
export function emptyBox(): Box {
  return { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
}

/** Grows `box` by a centre point with half extents (`hw`, `hh`). */
export function growBox(box: Box, x: number, y: number, hw = 0, hh = 0): void {
  if (x - hw < box.minX) box.minX = x - hw;
  if (y - hh < box.minY) box.minY = y - hh;
  if (x + hw > box.maxX) box.maxX = x + hw;
  if (y + hh > box.maxY) box.maxY = y + hh;
}

/** True when `growBox` saw at least one point. */
export function isBoxValid(box: Box): boolean {
  return box.minX <= box.maxX && box.minY <= box.maxY;
}

/**
 * Axis-aligned half extents of a footprint of half size (`halfW`, `halfH`)
 * rotated by `rotationDeg`.
 */
export function rotatedHalfExtents(halfW: number, halfH: number, rotationDeg: number): { hw: number; hh: number } {
  if (!rotationDeg) return { hw: halfW, hh: halfH };
  const r = (rotationDeg * Math.PI) / 180;
  const c = Math.abs(Math.cos(r));
  const s = Math.abs(Math.sin(r));
  return { hw: c * halfW + s * halfH, hh: s * halfW + c * halfH };
}

// ── Handles ─────────────────────────────────────────────────────────────────

/** Position of a handle on a box. */
export function handlePoint(box: Box, handle: FrameHandle): FramePoint {
  const cx = (box.minX + box.maxX) / 2;
  const cy = (box.minY + box.maxY) / 2;
  const x = handle.includes('w') ? box.minX : handle.includes('e') ? box.maxX : cx;
  const y = handle.includes('n') ? box.minY : handle.includes('s') ? box.maxY : cy;
  return { x, y };
}

/** CSS resize cursor of a handle. */
export function handleCursor(handle: FrameHandle): string {
  switch (handle) {
    case 'n': case 's': return 'ns-resize';
    case 'e': case 'w': return 'ew-resize';
    case 'ne': case 'sw': return 'nesw-resize';
    case 'nw': case 'se': return 'nwse-resize';
  }
}

// ── Scaling ─────────────────────────────────────────────────────────────────

/** Options of a handle drag. */
export interface ScaleOptions {
  /** Alt: scale around the centre instead of the opposite edge. */
  fromCentre?: boolean;
  /** Shift on a corner: one factor for both axes (keeps the proportions). */
  uniform?: boolean;
}

/**
 * Per-axis scale of one side: the dragged outer edge moved from `edge` to
 * `pointer`; the centre box spans `cMin`..`cMax` with the outer margin
 * `margin` beyond the dragged side. Returns the anchor and the factor, or
 * factor 1 when the centres have no extent on this axis (nothing to spread).
 */
function axisScale(cMin: number, cMax: number, dragMax: boolean, margin: number, pointer: number, fromCentre: boolean): { anchor: number; s: number } {
  const span = cMax - cMin;
  const anchor = fromCentre ? (cMin + cMax) / 2 : dragMax ? cMin : cMax;
  if (span < 1e-9) return { anchor, s: 1 };
  // Where the dragged centre edge goes (outer edge minus its margin).
  const target = dragMax ? pointer - margin : pointer + margin;
  const from = dragMax ? cMax : cMin;
  const s = (target - anchor) / (from - anchor);
  // No mirroring: the frame stops at zero width (all on the anchor line).
  return { anchor, s: Math.max(0, s) };
}

/**
 * Scale of the centres for a handle dragged to `pointer` (canvas world px),
 * from the frame at drag start.
 */
export function frameScale(frame: SelectionFrame, handle: FrameHandle, pointer: FramePoint, options: ScaleOptions = {}): FrameScale {
  const { outer, centres } = frame;
  const fromCentre = !!options.fromCentre;
  let sx = 1;
  let sy = 1;
  let ax = (centres.minX + centres.maxX) / 2;
  let ay = (centres.minY + centres.maxY) / 2;
  if (handle.includes('e') || handle.includes('w')) {
    const east = handle.includes('e');
    const r = axisScale(centres.minX, centres.maxX, east, east ? outer.maxX - centres.maxX : centres.minX - outer.minX, pointer.x, fromCentre);
    sx = r.s;
    ax = r.anchor;
  }
  if (handle.includes('n') || handle.includes('s')) {
    const south = handle.includes('s');
    const r = axisScale(centres.minY, centres.maxY, south, south ? outer.maxY - centres.maxY : centres.minY - outer.minY, pointer.y, fromCentre);
    sy = r.s;
    ay = r.anchor;
  }
  if (options.uniform && handle.length === 2) {
    // Corner with Shift: the larger change wins on both axes.
    const s = Math.abs(sx - 1) >= Math.abs(sy - 1) ? sx : sy;
    sx = s;
    sy = s;
  }
  return { anchor: { x: ax, y: ay }, sx, sy };
}

/** Where a fixture centre `p` goes under `scale`. */
export function scalePoint(p: FramePoint, scale: FrameScale): FramePoint {
  return {
    x: scale.anchor.x + (p.x - scale.anchor.x) * scale.sx,
    y: scale.anchor.y + (p.y - scale.anchor.y) * scale.sy,
  };
}

/** The frame after `scale` (centres mapped, the outer margins kept). */
export function scaledFrame(frame: SelectionFrame, scale: FrameScale): SelectionFrame {
  const a = scalePoint({ x: frame.centres.minX, y: frame.centres.minY }, scale);
  const b = scalePoint({ x: frame.centres.maxX, y: frame.centres.maxY }, scale);
  const centres = { minX: Math.min(a.x, b.x), minY: Math.min(a.y, b.y), maxX: Math.max(a.x, b.x), maxY: Math.max(a.y, b.y) };
  return {
    centres,
    outer: {
      minX: centres.minX - (frame.centres.minX - frame.outer.minX),
      minY: centres.minY - (frame.centres.minY - frame.outer.minY),
      maxX: centres.maxX + (frame.outer.maxX - frame.centres.maxX),
      maxY: centres.maxY + (frame.outer.maxY - frame.centres.maxY),
    },
  };
}

/** The frame moved by (`dx`, `dy`) (a running move drag). */
export function translatedFrame(frame: SelectionFrame, dx: number, dy: number): SelectionFrame {
  const move = (b: Box): Box => ({ minX: b.minX + dx, minY: b.minY + dy, maxX: b.maxX + dx, maxY: b.maxY + dy });
  return { outer: move(frame.outer), centres: move(frame.centres) };
}

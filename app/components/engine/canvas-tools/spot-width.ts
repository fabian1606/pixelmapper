/**
 * Spot width handle of Travel and Rotate (approved UX FR-C, plan §4.6),
 * pure part: where the square width handle sits and how dragging it maps
 * onto the segment's `width`.
 *
 * - The "rig" is the bounding box of the effect's fixtures (padded a bit).
 * - Band (no `width`): the handle sits outside the rig — across the middle of
 *   the travel arrow, or on the rotate's start ray — `BAND_HANDLE_MARGIN_PX`
 *   beyond the rig's edge.
 * - Dragged into the rig it becomes a spot: travel width = twice the
 *   distance from the arrow line, drawn as two dashed edges at ±width/2;
 *   rotate = an orbiting spot whose width is measured along the ray across
 *   the orbit ring (edges are two dashed circles). Dragged out again = band
 *   (`width` cleared).
 *
 * Positions are normalized world space (square world), px via `project`.
 */
import type { MotionSegment, Vec2 } from '~/utils/effects/types';
import { rotateStartAngle, type ScreenLine, type ScreenPoint } from './glyph-geometry';

// ── Constants ────────────────────────────────────────────────────────────────

/** Padding of the rig bounding box (normalized world units). */
export const RIG_PAD = 0.03;
/** Distance of the band handle beyond the rig's edge (px). */
export const BAND_HANDLE_MARGIN_PX = 24;
/** Smallest spot width (normalized world units). */
export const MIN_SPOT_WIDTH = 0.01;
/** Orbit radius the engine uses for a rotate without radius or direction. */
export const DEFAULT_ORBIT_RADIUS = 0.25;
/** Tooltip of the handle. */
export const WIDTH_HANDLE_TOOLTIP = 'Width · drag in for a spot';

// ── Rig ──────────────────────────────────────────────────────────────────────

/** Axis-aligned box in normalized world units. */
export interface RigBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** Padded bounding box of `points`, or null without points. */
export function rigBounds(points: readonly Vec2[], pad = RIG_PAD): RigBounds | null {
  if (points.length === 0) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of points) {
    minX = Math.min(minX, p.x); minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y);
  }
  return { minX: minX - pad, minY: minY - pad, maxX: maxX + pad, maxY: maxY + pad };
}

/** Whether `p` lies inside the rig. */
export function insideRig(p: Vec2, rig: RigBounds): boolean {
  return p.x >= rig.minX && p.x <= rig.maxX && p.y >= rig.minY && p.y <= rig.maxY;
}

/** Distance from `p` along unit direction `d` to where the ray leaves the rig (0 when `p` is outside). */
export function rayExit(p: Vec2, d: Vec2, rig: RigBounds): number {
  if (!insideRig(p, rig)) return 0;
  const tx = d.x > 1e-9 ? (rig.maxX - p.x) / d.x : d.x < -1e-9 ? (rig.minX - p.x) / d.x : Infinity;
  const ty = d.y > 1e-9 ? (rig.maxY - p.y) / d.y : d.y < -1e-9 ? (rig.minY - p.y) / d.y : Infinity;
  return Math.max(0, Math.min(tx, ty));
}

// ── Geometry per kind ────────────────────────────────────────────────────────

/** Whether the segment kind has a width handle. */
export function hasWidthHandle(seg: MotionSegment): boolean {
  return seg.kind === 'travel' || seg.kind === 'rotate';
}

/** Whether the segment is a spot (a positive width). */
export function isSpot(seg: MotionSegment): boolean {
  return typeof seg.width === 'number' && seg.width > 0;
}

/** Orbit radius of a rotate spot, like the engine: radius, else |target − origin|, else 0.25. */
export function orbitRadius(seg: MotionSegment): number {
  if (typeof seg.radius === 'number' && seg.radius > 0) return seg.radius;
  const t = seg.target;
  const d = t ? Math.hypot(t.x - seg.origin.x, t.y - seg.origin.y) : 0;
  return d > 1e-9 ? d : DEFAULT_ORBIT_RADIUS;
}

/** Unit normal of a travel arrow, pointing up on screen (left for a vertical arrow). */
function travelNormal(seg: MotionSegment): Vec2 {
  const t = seg.target ?? seg.origin;
  const dx = t.x - seg.origin.x;
  const dy = t.y - seg.origin.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-9) return { x: 0, y: -1 };
  let n = { x: -dy / len, y: dx / len };
  if (n.y > 1e-9 || (Math.abs(n.y) <= 1e-9 && n.x > 0)) n = { x: -n.x, y: -n.y };
  return n;
}

/** Unit direction of a rotate's start ray. */
function rayDirection(seg: MotionSegment): Vec2 {
  const a = rotateStartAngle(seg);
  return { x: Math.cos(a), y: Math.sin(a) };
}

/** Width handle in px with what it is anchored to and the spot's edges. */
export interface WidthHandleView {
  /** Handle center. */
  x: number;
  y: number;
  /** Where the dotted connector starts (arrow middle / rotate center). */
  anchor: ScreenPoint;
  spot: boolean;
  /** Travel spot: the two dashed edges along the arrow. */
  edges: ScreenLine[];
  /** Rotate spot: center and px radii of the two dashed edge circles. */
  rings: { cx: number; cy: number; r: number }[];
}

/**
 * Width handle of a selected travel / rotate, or null for other kinds.
 * `pxPerUnit` = px per normalized world unit; `rig` = padded fixture box
 * (null: the band handle sits `BAND_HANDLE_MARGIN_PX` from the anchor).
 */
export function widthHandleFor(
  seg: MotionSegment,
  project: (p: Vec2) => ScreenPoint,
  pxPerUnit: number,
  rig: RigBounds | null,
): WidthHandleView | null {
  if (!hasWidthHandle(seg)) return null;
  const spot = isSpot(seg);
  const w = spot ? seg.width! : 0;
  if (seg.kind === 'travel') {
    const target = seg.target ?? seg.origin;
    const mid = { x: (seg.origin.x + target.x) / 2, y: (seg.origin.y + target.y) / 2 };
    const n = travelNormal(seg);
    const anchor = project(mid);
    if (spot) {
      const h = project({ x: mid.x + n.x * w / 2, y: mid.y + n.y * w / 2 });
      const edge = (s: number) => {
        const a = project({ x: seg.origin.x + n.x * s, y: seg.origin.y + n.y * s });
        const b = project({ x: target.x + n.x * s, y: target.y + n.y * s });
        return { x1: a.x, y1: a.y, x2: b.x, y2: b.y };
      };
      return { x: h.x, y: h.y, anchor, spot, edges: [edge(w / 2), edge(-w / 2)], rings: [] };
    }
    const exit = rig ? rayExit(mid, n, rig) : 0;
    const out = project({ x: mid.x + n.x * exit, y: mid.y + n.y * exit });
    return { x: out.x + n.x * BAND_HANDLE_MARGIN_PX, y: out.y + n.y * BAND_HANDLE_MARGIN_PX, anchor, spot, edges: [], rings: [] };
  }
  // Rotate: on the start ray.
  const d = rayDirection(seg);
  const anchor = project(seg.origin);
  if (spot) {
    const r = orbitRadius(seg);
    const h = project({ x: seg.origin.x + d.x * (r + w / 2), y: seg.origin.y + d.y * (r + w / 2) });
    const rings = [r - w / 2, r + w / 2].filter(v => v > 0).map(v => ({ cx: anchor.x, cy: anchor.y, r: v * pxPerUnit }));
    return { x: h.x, y: h.y, anchor, spot, edges: [], rings };
  }
  const exit = rig ? rayExit(seg.origin, d, rig) : 0;
  const out = project({ x: seg.origin.x + d.x * exit, y: seg.origin.y + d.y * exit });
  return { x: out.x + d.x * BAND_HANDLE_MARGIN_PX, y: out.y + d.y * BAND_HANDLE_MARGIN_PX, anchor, spot, edges: [], rings: [] };
}

// ── Drag → model ─────────────────────────────────────────────────────────────

/** Distance of `p` from the infinite line through `a` and `b`. */
function lineDistance(p: Vec2, a: Vec2, b: Vec2): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-9) return Math.hypot(p.x - a.x, p.y - a.y);
  return Math.abs((p.x - a.x) * dy - (p.y - a.y) * dx) / len;
}

/** Orbit radius of a rotate becoming a spot without a stored radius: half the reach to the rig's corners. */
function defaultOrbit(seg: MotionSegment, rig: RigBounds | null): number {
  if (!rig) return DEFAULT_ORBIT_RADIUS;
  const c = seg.origin;
  const reach = Math.max(
    Math.hypot(rig.minX - c.x, rig.minY - c.y), Math.hypot(rig.maxX - c.x, rig.minY - c.y),
    Math.hypot(rig.minX - c.x, rig.maxY - c.y), Math.hypot(rig.maxX - c.x, rig.maxY - c.y),
  );
  return Math.max(MIN_SPOT_WIDTH, reach / 2);
}

/**
 * Segment fields of a width-handle drag with the pointer at `p`: outside the
 * rig = band (`width` cleared); inside = spot with the measured width. A
 * rotate becoming a spot without a radius gets an orbit radius (half the
 * reach to the rig's corners) so the width has a ring to sit on.
 */
export function widthDragPatch(seg: MotionSegment, p: Vec2, rig: RigBounds | null): Partial<MotionSegment> {
  if (!hasWidthHandle(seg)) return {};
  if (!rig || !insideRig(p, rig)) return { width: undefined };
  if (seg.kind === 'travel') {
    const w = 2 * lineDistance(p, seg.origin, seg.target ?? seg.origin);
    return { width: Math.max(MIN_SPOT_WIDTH, w) };
  }
  const hasRadius = typeof seg.radius === 'number' && seg.radius > 0;
  const r = hasRadius ? seg.radius! : defaultOrbit(seg, rig);
  const d = rayDirection(seg);
  const along = (p.x - seg.origin.x) * d.x + (p.y - seg.origin.y) * d.y;
  const width = Math.max(MIN_SPOT_WIDTH, 2 * Math.abs(along - r));
  return hasRadius ? { width } : { width, radius: r };
}

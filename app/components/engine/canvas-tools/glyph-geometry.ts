/**
 * Motion glyphs on the canvas (approved variant G1 + handles "H", plan §4.5),
 * pure part: screen geometry of a segment's glyph, its handles and how a
 * handle drag maps back onto the segment.
 *
 * - Travel: line from the start dot to an arrow tip; easing marks along the
 *   line only when easing ≠ linear or a curve is drawn (they sit where the
 *   front is at equal time steps). Handles: start (round, move), tip (the
 *   arrow head).
 * - Expand: center + dashed ring. Handles: center (round, move), radius
 *   (square on the ring, size). Further origins (handles mode) each get a
 *   ring of the shared radius; their handles live in `expand-origins.ts`.
 * - Pulse: no glyph (it has no space).
 * - Rotate: arc around the center starting at the start angle. Handles:
 *   center (round, move), start angle (square at the arc start).
 * - Pattern (Phase 5, N-A): its drawn order line, dashed, with a start dot
 *   and an arrow tip. Handles: line start (round), line end (the tip).
 *   Without a drawn line (order from the main axis) it has no glyph.
 *
 * Model positions are normalized world space (0–1); `project` maps them to
 * viewport px, `pxPerUnit` is the viewport px of one normalized world unit.
 */
import type { Easing, MotionSegment, Vec2 } from '~/utils/effects/types';
import { curveValue, expandOrigins, originModeOf, usesCurve } from '~/utils/effects/motion-features';
import { setPatternLine } from '~/utils/effects/pattern';
import { clampToWorld, MIN_EXPAND_RADIUS, ROTATE_DIRECTION_LENGTH, type WorldBounds } from './motion-gestures';
import type { ViewFace } from '~/utils/views/view-faces';

// ── Constants ────────────────────────────────────────────────────────────────

/** Length of the arrow head along the line (px). */
export const ARROW_HEAD_PX = 14;
/** Half width of the arrow head (px). */
export const ARROW_HALF_WIDTH_PX = 7;
/** Radius of the rotate arc (px; only the direction is stored in the model). */
export const ROTATE_ARC_PX = 40;
/** Sweep of the rotate arc (degrees). */
export const ROTATE_SWEEP_DEG = 270;
/** Easing marks between start and tip. */
export const EASING_MARK_COUNT = 7;
/** Half length of an easing mark across the line (px). */
export const EASING_MARK_HALF_PX = 6;

/** A point in viewport px. */
export interface ScreenPoint {
  x: number;
  y: number;
}

/** A short line in viewport px. */
export interface ScreenLine {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** Which spatial quantity a handle edits. */
export type HandleRole = 'origin' | 'target' | 'radius' | 'angle' | 'lineFrom' | 'lineTo';

/** A handle in viewport px: round = move, square = size, tip = arrow head. */
export interface HandleView {
  role: HandleRole;
  shape: 'round' | 'square' | 'tip';
  x: number;
  y: number;
}

/** Travel arrow glyph. */
export interface TravelGlyph {
  kind: 'travel';
  start: ScreenPoint;
  /** Where the line ends (base of the head). */
  lineEnd: ScreenPoint;
  tip: ScreenPoint;
  /** SVG polygon points of the head. */
  head: string;
  marks: ScreenLine[];
}

/** Expand glyph: center + ring. */
export interface ExpandGlyph {
  kind: 'expand';
  center: ScreenPoint;
  /** Ring radius in px. */
  r: number;
  /** Centers of the further origins (handles mode), each with a ring of `r`. */
  extra: ScreenPoint[];
}

/** Rotate glyph: arc with an arrow head at its end. */
export interface RotateGlyph {
  kind: 'rotate';
  center: ScreenPoint;
  /** SVG path of the arc. */
  arc: string;
  /** SVG path of the head at the arc end. */
  head: string;
  /** Arc start (start angle handle). */
  startPoint: ScreenPoint;
}

/** Pattern order line: same shape as the travel arrow, drawn dashed. */
export interface PatternGlyph extends Omit<TravelGlyph, 'kind' | 'marks'> {
  kind: 'pattern';
}

/** Glyph of any drawable segment kind. */
export type Glyph = TravelGlyph | ExpandGlyph | RotateGlyph | PatternGlyph;

// ── Easing ───────────────────────────────────────────────────────────────────

/** Eased progress, same quadratic curves as the engine (`motion.rs` `Easing::apply`). */
export function easeProgress(easing: Easing, t: number): number {
  switch (easing) {
    case 'ease-in': return t * t;
    case 'ease-out': return 1 - (1 - t) * (1 - t);
    case 'ease-in-out': return t < 0.5 ? 2 * t * t : 1 - 2 * (1 - t) * (1 - t);
    default: return t;
  }
}

// ── Glyph geometry ───────────────────────────────────────────────────────────

/** Point on a circle (angle in radians, y down). */
function polar(c: ScreenPoint, r: number, a: number): ScreenPoint {
  return { x: c.x + r * Math.cos(a), y: c.y + r * Math.sin(a) };
}

/** Rounds to 0.01 px so SVG strings stay short and stable. */
function n(v: number): number {
  return Math.round(v * 100) / 100;
}

/** Arrow from `from` to `to` (travel arrow, pattern line). */
function arrowGlyph(seg: MotionSegment, from: Vec2, to: Vec2, project: (p: Vec2) => ScreenPoint): TravelGlyph {
  const start = project(from);
  const tip = project(to);
  const dx = tip.x - start.x;
  const dy = tip.y - start.y;
  const len = Math.hypot(dx, dy);
  // Unit direction (+x for a degenerate arrow) and its normal.
  const ux = len > 1e-6 ? dx / len : 1;
  const uy = len > 1e-6 ? dy / len : 0;
  const headLen = Math.min(ARROW_HEAD_PX, len);
  const base = { x: tip.x - ux * headLen, y: tip.y - uy * headLen };
  const left = { x: base.x - uy * ARROW_HALF_WIDTH_PX, y: base.y + ux * ARROW_HALF_WIDTH_PX };
  const right = { x: base.x + uy * ARROW_HALF_WIDTH_PX, y: base.y - ux * ARROW_HALF_WIDTH_PX };
  const marks: ScreenLine[] = [];
  const curve = usesCurve(seg) ? seg.curve! : null;
  if (seg.easing !== 'linear' || curve) {
    // Front position at equal time steps: dense where the front is slow.
    for (let i = 1; i <= EASING_MARK_COUNT; i++) {
      const t = i / (EASING_MARK_COUNT + 1);
      const d = (curve ? curveValue(curve, t) : easeProgress(seg.easing, t)) * (len - headLen);
      const c = { x: start.x + ux * d, y: start.y + uy * d };
      marks.push({
        x1: n(c.x - uy * EASING_MARK_HALF_PX), y1: n(c.y + ux * EASING_MARK_HALF_PX),
        x2: n(c.x + uy * EASING_MARK_HALF_PX), y2: n(c.y - ux * EASING_MARK_HALF_PX),
      });
    }
  }
  return {
    kind: 'travel',
    start,
    lineEnd: base,
    tip,
    head: `${n(tip.x)},${n(tip.y)} ${n(left.x)},${n(left.y)} ${n(right.x)},${n(right.y)}`,
    marks,
  };
}

/** Start angle of a rotate in radians (screen, y down); +x without a direction. */
export function rotateStartAngle(seg: MotionSegment): number {
  const t = seg.target;
  if (!t) return 0;
  const dx = t.x - seg.origin.x;
  const dy = t.y - seg.origin.y;
  return Math.abs(dx) + Math.abs(dy) > 1e-9 ? Math.atan2(dy, dx) : 0;
}

/** Rotate arc around the origin, from the start angle, clockwise on screen. */
function rotateGlyph(seg: MotionSegment, project: (p: Vec2) => ScreenPoint): RotateGlyph {
  const center = project(seg.origin);
  const a0 = rotateStartAngle(seg);
  const a1 = a0 + (ROTATE_SWEEP_DEG * Math.PI) / 180;
  const p0 = polar(center, ROTATE_ARC_PX, a0);
  const p1 = polar(center, ROTATE_ARC_PX, a1);
  const large = ROTATE_SWEEP_DEG > 180 ? 1 : 0;
  // Head: a chevron at the arc end along its tangent (clockwise = +90°).
  const tx = Math.cos(a1 + Math.PI / 2);
  const ty = Math.sin(a1 + Math.PI / 2);
  const back = { x: p1.x - tx * 8, y: p1.y - ty * 8 };
  const w1 = { x: back.x + ty * 5, y: back.y - tx * 5 };
  const w2 = { x: back.x - ty * 5, y: back.y + tx * 5 };
  return {
    kind: 'rotate',
    center,
    arc: `M${n(p0.x)},${n(p0.y)} A${ROTATE_ARC_PX},${ROTATE_ARC_PX} 0 ${large} 1 ${n(p1.x)},${n(p1.y)}`,
    head: `M${n(w1.x)},${n(w1.y)} L${n(p1.x)},${n(p1.y)} L${n(w2.x)},${n(w2.y)}`,
    startPoint: p0,
  };
}

/**
 * Glyph of a segment in viewport px, or null for kinds without a glyph
 * (a pattern without a drawn line). `pxPerUnit` = viewport px per normalized world unit.
 */
export function glyphFor(seg: MotionSegment, project: (p: Vec2) => ScreenPoint, pxPerUnit: number): Glyph | null {
  switch (seg.kind) {
    case 'travel': return arrowGlyph(seg, seg.origin, seg.target ?? seg.origin, project);
    case 'expand': {
      // Random origins move every pass: only the first origin shows (the radius preview).
      const extra = originModeOf(seg) === 'random' ? [] : expandOrigins(seg).slice(1).map(project);
      return { kind: 'expand', center: project(seg.origin), r: (seg.radius ?? 0) * pxPerUnit, extra };
    }
    case 'rotate': return rotateGlyph(seg, project);
    case 'pattern': {
      const line = seg.pattern?.line;
      if (!line) return null;
      const { marks: _m, ...arrow } = arrowGlyph({ ...seg, easing: 'linear', curve: undefined }, line.from, line.to, project);
      return { ...arrow, kind: 'pattern' };
    }
    default: return null;
  }
}

/** Handles of a selected segment's glyph (round = move, square = size). */
export function handlesFor(glyph: Glyph): HandleView[] {
  switch (glyph.kind) {
    case 'travel':
      return [
        { role: 'origin', shape: 'round', ...glyph.start },
        { role: 'target', shape: 'tip', ...glyph.tip },
      ];
    case 'expand':
      return [
        { role: 'origin', shape: 'round', ...glyph.center },
        { role: 'radius', shape: 'square', x: glyph.center.x + glyph.r, y: glyph.center.y },
      ];
    case 'rotate':
      return [
        { role: 'origin', shape: 'round', ...glyph.center },
        { role: 'angle', shape: 'square', ...glyph.startPoint },
      ];
    case 'pattern':
      return [
        { role: 'lineFrom', shape: 'round', ...glyph.start },
        { role: 'lineTo', shape: 'tip', ...glyph.tip },
      ];
  }
}

// ── Handle drag → model ──────────────────────────────────────────────────────

/**
 * The segment fields a handle drag sets, with the pointer at `p`
 * (normalized world). Points are clamped into the world (`bounds`, default the 0–1 room); a rotate keeps its
 * start direction when its center moves; a radius has a minimum.
 */
export function handleDragPatch(seg: MotionSegment, role: HandleRole, p: Vec2, face: ViewFace = 'top', bounds?: WorldBounds): Partial<MotionSegment> {
  const point = clampToWorld(p, face, bounds);
  switch (role) {
    case 'origin':
      if (seg.kind === 'rotate' && seg.target) {
        const dx = seg.target.x - seg.origin.x;
        const dy = seg.target.y - seg.origin.y;
        return { origin: point, target: { x: point.x + dx, y: point.y + dy } };
      }
      return { origin: point };
    case 'target':
      return { target: point };
    case 'radius':
      return { radius: Math.max(MIN_EXPAND_RADIUS, Math.hypot(p.x - seg.origin.x, p.y - seg.origin.y)) };
    case 'lineFrom':
    case 'lineTo': {
      // Moving a line end re-orders by projection (drawn order, ranks cleared).
      const line = seg.pattern?.line ?? { from: seg.origin, to: seg.target ?? seg.origin };
      const from = role === 'lineFrom' ? point : line.from;
      const to = role === 'lineTo' ? point : line.to;
      const moved = setPatternLine(seg, from, to);
      return { pattern: moved.pattern, origin: from, target: to };
    }
    case 'angle': {
      const dx = p.x - seg.origin.x;
      const dy = p.y - seg.origin.y;
      const len = Math.hypot(dx, dy);
      if (len < 1e-9) return {};
      return {
        target: {
          x: seg.origin.x + (dx / len) * ROTATE_DIRECTION_LENGTH,
          y: seg.origin.y + (dy / len) * ROTATE_DIRECTION_LENGTH,
        },
      };
    }
  }
}

/** Undo label of a handle drag. */
export function handleDragLabel(role: HandleRole): string {
  switch (role) {
    case 'origin': return 'Move Motion Start';
    case 'target': return 'Move Arrow Tip';
    case 'radius': return 'Change Expand Radius';
    case 'angle': return 'Change Rotate Angle';
    case 'lineFrom':
    case 'lineTo': return 'Move Pattern Line';
  }
}

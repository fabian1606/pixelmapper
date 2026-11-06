/**
 * Canvas gestures of the Motion tools (design rules 14–16, plan §4.3), pure
 * part: a finished pointer gesture → a new motion segment, added to the
 * effect through `addMotionSegment` (fills an empty layer; otherwise halves
 * the last segment and snaps the start onto the previous end point).
 *
 * - Arrow: drag origin → target creates a `travel` segment.
 * - Point: a click creates an `expand` segment around the click; its radius
 *   reaches the farthest fixture of the effect, so the ring sweeps over all
 *   of them right away.
 * - Rotate: a click sets the center of a `rotate` segment (start angle +x).
 * - Pattern: drag a line creates a `pattern` segment ordered by projection
 *   on that line (drawn order, every 2nd; approved UX PT-A).
 *
 * Positions are normalized world space (0–1), like `Vec2` in the model.
 */
import { createMotionSegment } from '~/utils/effects/defaults';
import { addMotionSegment, type AddResult } from '~/utils/effects/effect-edits';
import { setPatternLine } from '~/utils/effects/pattern';
import type { Effect, MotionSegment, Vec2 } from '~/utils/effects/types';
import { isHorizontalFace, type ViewFace } from '~/utils/views/view-faces';
import { withFace } from '~/utils/views/bound-views';

// ── Constants ────────────────────────────────────────────────────────────────

/** Motion tools that create a segment with a canvas gesture. */
export type MotionGestureTool = 'arrow' | 'point' | 'rotate' | 'pattern';

/** Tools whose gesture is a drag (a click creates nothing, the tool stays armed). */
export const DRAG_GESTURE_TOOLS: readonly MotionGestureTool[] = ['arrow', 'pattern'];

/** An arrow (or line) shorter than this (screen px) is a click, not a drag: nothing is created. */
export const MIN_ARROW_PX = 8;

/** Radius of an expand without fixtures to reach (normalized world-x units). */
export const DEFAULT_EXPAND_RADIUS = 0.25;

/** Smallest radius of a new expand (normalized world-x units). */
export const MIN_EXPAND_RADIUS = 0.02;

/** Length of the stored start direction of a rotate (only its direction matters). */
export const ROTATE_DIRECTION_LENGTH = 0.1;

/** A finished canvas gesture of a motion tool. */
export interface MotionGesture {
  tool: MotionGestureTool;
  /** View face the gesture is drawn in (clamping bounds, the new segment's `view`); default top. */
  face?: ViewFace;
  /** Pointer-down position (normalized world). */
  start: Vec2;
  /** Pointer-up position (normalized world). */
  end: Vec2;
  /** Distance between start and end in screen px (click vs. drag). */
  dragPx: number;
  /**
   * Largest radius of a new expand (normalized world units), so the ring and
   * its size handle stay on the visible canvas (not under the panel).
   */
  maxRadius?: number;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Clamps a point into the world of a view face: 0–1 on both axes in top /
 * bottom; in the side faces 0–1 horizontally and from the floor (v = 0)
 * upward without limit (height is unbounded, up = negative v).
 */
export function clampToWorld(p: Vec2, face: ViewFace = 'top'): Vec2 {
  const x = Math.min(1, Math.max(0, p.x));
  if (!isHorizontalFace(face)) return { x, y: Math.min(0, p.y) };
  return { x, y: Math.min(1, Math.max(0, p.y)) };
}

/**
 * Default radius of an expand at `center`: the distance to the farthest of
 * `points` (the effect's fixtures), at least `MIN_EXPAND_RADIUS`;
 * `DEFAULT_EXPAND_RADIUS` without points.
 */
export function expandRadiusFor(center: Vec2, points: readonly Vec2[], maxRadius = Infinity): number {
  let reach = DEFAULT_EXPAND_RADIUS;
  if (points.length > 0) {
    reach = 0;
    for (const p of points) reach = Math.max(reach, Math.hypot(p.x - center.x, p.y - center.y));
  }
  return Math.max(MIN_EXPAND_RADIUS, Math.min(reach, maxRadius));
}

/** A rectangle in viewport px (the visible part of the canvas). */
export interface ViewRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * Largest ring radius in px around `center` that stays inside `visible`
 * with `marginPx` to spare (the size handle sits on the ring's right side);
 * 0 when the center itself is outside.
 */
export function maxVisibleRadiusPx(center: { x: number; y: number }, visible: ViewRect, marginPx = 12): number {
  const d = Math.min(center.x - visible.left, visible.right - center.x, center.y - visible.top, visible.bottom - center.y);
  return Math.max(0, d - marginPx);
}

// ── Gesture → segment ────────────────────────────────────────────────────────

/**
 * The segment a gesture creates, or null when the gesture creates nothing
 * (an arrow that was only clicked: the tool stays armed, rule 14).
 * `fixturePoints` are the normalized positions of the effect's fixtures.
 */
export function segmentFromGesture(gesture: MotionGesture, fixturePoints: readonly Vec2[] = []): MotionSegment | null {
  const seg = segmentShape(gesture, fixturePoints);
  // The segment computes in the face it was drawn in (view per element).
  return seg ? withFace(seg, gesture.face) : null;
}

/** Shape of the gesture's segment (positions in the gesture's face), or null. */
function segmentShape(gesture: MotionGesture, fixturePoints: readonly Vec2[]): MotionSegment | null {
  const start = clampToWorld(gesture.start, gesture.face);
  switch (gesture.tool) {
    case 'arrow':
      if (gesture.dragPx < MIN_ARROW_PX) return null;
      return createMotionSegment('travel', { origin: start, target: clampToWorld(gesture.end, gesture.face) });
    case 'point':
      return createMotionSegment('expand', { origin: start, radius: expandRadiusFor(start, fixturePoints, gesture.maxRadius) });
    case 'rotate':
      return createMotionSegment('rotate', {
        origin: start,
        target: { x: start.x + ROTATE_DIRECTION_LENGTH, y: start.y },
      });
    case 'pattern': {
      if (gesture.dragPx < MIN_ARROW_PX) return null;
      const end = clampToWorld(gesture.end, gesture.face);
      return setPatternLine(createMotionSegment('pattern', { origin: start, target: end }), start, end);
    }
  }
}

/**
 * Adds the gesture's segment to `effect` (rules 15/16). For a rotate the
 * stored start direction follows a snapped origin. Null when the gesture
 * creates nothing.
 */
export function applyMotionGesture(effect: Effect, gesture: MotionGesture, fixturePoints: readonly Vec2[] = []): AddResult | null {
  const segment = segmentFromGesture(gesture, fixturePoints);
  if (!segment) return null;
  const result = addMotionSegment(effect, segment);
  // A pattern keeps its drawn line (`origin` only feeds the start snap).
  if (segment.kind !== 'rotate') return result;
  // The origin may have snapped onto the previous end point: keep the direction.
  const added = result.effect.motion.items.find(s => s.id === result.id);
  if (!added || (added.origin.x === segment.origin.x && added.origin.y === segment.origin.y)) return result;
  const target = { x: added.origin.x + ROTATE_DIRECTION_LENGTH, y: added.origin.y };
  return {
    id: result.id,
    effect: {
      ...result.effect,
      motion: {
        ...result.effect.motion,
        items: result.effect.motion.items.map(s => (s.id === result.id ? { ...s, target } : s)),
      },
    },
  };
}

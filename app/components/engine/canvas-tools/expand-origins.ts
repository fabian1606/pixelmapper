/**
 * Several Expand origins on the canvas (pure part): which segments take
 * origin edits, the handles of the further origins in viewport px, the
 * patches of add / move / remove and the Backspace gate of a selected
 * origin. The stateful wiring lives in `use-expand-origins.ts`, the
 * drawing in `ExpandOriginHandles.vue`.
 *
 * Origin indices follow `expandOrigins(seg)`: 0 = `origin` (the main
 * handle), 1… = `origins` in creation order.
 */
import { addOrigin, expandOrigins, moveOrigin, originModeOf, removeOrigin } from '~/utils/effects/motion-features';
import type { MotionSegment, Vec2 } from '~/utils/effects/types';
import type { ViewFace } from '~/utils/views/view-faces';
import type { ExpandGlyph, ScreenPoint } from './glyph-geometry';
import { clampToWorld, type WorldBounds } from './motion-gestures';

// ── Constants ────────────────────────────────────────────────────────────────

/** Undo labels of the origin edits. */
export const ORIGIN_LABELS = {
  add: 'Add Expand Origin',
  move: 'Move Expand Origin',
  remove: 'Remove Expand Origin',
} as const;

// ── Applicability ────────────────────────────────────────────────────────────

/** Whether a segment takes origin edits: an expand in handles mode (random has no handle origins). */
export function editsOrigins(seg: MotionSegment | null | undefined): seg is MotionSegment {
  return !!seg && seg.kind === 'expand' && originModeOf(seg) === 'handles';
}

/** Number of handle origins of a segment (0 when it takes no origin edits). */
export function originCount(seg: MotionSegment | null | undefined): number {
  return editsOrigins(seg) ? expandOrigins(seg).length : 0;
}

// ── Handles ──────────────────────────────────────────────────────────────────

/** Handle of a further origin in viewport px with its origin index (≥ 1). */
export interface OriginHandleView extends ScreenPoint {
  index: number;
}

/** Handles of the further origins of an expand glyph (empty in random mode). */
export function extraOriginHandles(glyph: Pick<ExpandGlyph, 'extra'>): OriginHandleView[] {
  return glyph.extra.map((p, i) => ({ index: i + 1, x: p.x, y: p.y }));
}

// ── Patches ──────────────────────────────────────────────────────────────────

/**
 * Fields of an added origin at `p` (clamped into the world of `face`, grown
 * to `bounds` around the effect's fixtures when given).
 */
export function addOriginPatch(seg: MotionSegment, p: Vec2, face: ViewFace, bounds?: WorldBounds): Partial<MotionSegment> {
  return { origins: addOrigin(seg, clampToWorld(p, face, bounds)).origins };
}

/** Fields of origin `index` dragged to `p` (clamped as in `addOriginPatch`). */
export function moveOriginPatch(seg: MotionSegment, index: number, p: Vec2, face: ViewFace, bounds?: WorldBounds): Partial<MotionSegment> {
  return moveOrigin(seg, index, clampToWorld(p, face, bounds));
}

/**
 * Fields after removing origin `index`, or null when nothing changes (the
 * last origin stays). `origins` is undefined once only one origin is left.
 */
export function removeOriginPatch(seg: MotionSegment, index: number): Partial<MotionSegment> | null {
  const next = removeOrigin(seg, index);
  if (next === seg) return null;
  return { origin: next.origin, origins: next.origins };
}

// ── Keyboard gate ────────────────────────────────────────────────────────────

/** Whether a key target is a text field or another focused widget (keys there are not ours). */
function isWidgetTarget(target: EventTarget | null, root: Element | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.tagName !== 'string') return false;
  if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable === true) return true;
  // The page itself or the overlay are ours; any other focused element is a widget.
  if (el === el.ownerDocument?.body || el === el.ownerDocument?.documentElement) return false;
  return !(root && root.contains(el));
}

/**
 * Whether Backspace / Delete removes the selected origin: the key is one of
 * them, an origin is selected and the event comes from the page body or the
 * overlay (not from a focused widget that uses the key itself).
 */
export function isOriginDeleteKey(e: Pick<KeyboardEvent, 'key' | 'target'>, hasSelection: boolean, root: Element | null): boolean {
  if (e.key !== 'Backspace' && e.key !== 'Delete') return false;
  return hasSelection && !isWidgetTarget(e.target, root);
}

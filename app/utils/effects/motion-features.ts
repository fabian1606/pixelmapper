/**
 * Pure helpers of the motion features added with packet 0x17 v7 (see
 * `types.ts` `MotionSegment` and rs-engine `motion_front.rs`): Pass, the
 * drawn easing curve, rotate arms / twist and expand origins (handles or
 * random). Absent fields mean today's behaviour everywhere; the edit
 * helpers return new segments and never mutate their input.
 */
import { newPatternSeed } from './pattern';
import type { CurvePoint, Envelope, MotionKind, MotionPass, MotionSegment, OriginMode, OriginSequence, Vec2 } from './types';

// ── Constants ────────────────────────────────────────────────────────────────

/** Most beams of a rotate. */
export const MAX_ARMS = 8;
/** Twist range of the panel fader (turns per normalized world unit). */
export const MAX_TWIST = 2;
/** Most random expand origins at once. */
export const MAX_RANDOM_ORIGINS = 5;
/**
 * Entries of the easing-curve LUT sent to the engine: a step drawn with the
 * editor's minimum point spacing (0.01) spans about 1.3 entries, so steps
 * stay crisp, and a drawn curve costs 256 bytes of the 64 KB effects packet.
 */
export const CURVE_LUT_SIZE = 128;
/** Largest edge softness of Fill / Clear (a full-width edge never finishes). */
export const MAX_EDGE = 0.95;

// ── Applicability ────────────────────────────────────────────────────────────

/** True for kinds that have a Pass (travel, expand, rotate). */
export function hasPass(kind: MotionKind): boolean {
  return kind === 'travel' || kind === 'expand' || kind === 'rotate';
}

/** Effective pass of a segment (`through` when absent or not applicable). */
export function passOf(seg: Pick<MotionSegment, 'kind' | 'pass'>): MotionPass {
  return hasPass(seg.kind) && (seg.pass === 'fill' || seg.pass === 'clear') ? seg.pass : 'through';
}

/** True for kinds with an easing (every kind except pulse). */
export function hasEasing(kind: MotionKind): boolean {
  return kind !== 'pulse';
}

// ── Rotate ───────────────────────────────────────────────────────────────────

/** Arms of a rotate as a whole number 1 … `MAX_ARMS` (absent = 1). */
export function armsOf(seg: Pick<MotionSegment, 'arms'>): number {
  const a = seg.arms;
  return typeof a === 'number' && Number.isFinite(a) ? Math.min(MAX_ARMS, Math.max(1, Math.round(a))) : 1;
}

/** Twist of a rotate (absent / invalid = 0). */
export function twistOf(seg: Pick<MotionSegment, 'twist'>): number {
  const t = seg.twist;
  return typeof t === 'number' && Number.isFinite(t) ? t : 0;
}

// ── Envelope edge (Fill / Clear) ─────────────────────────────────────────────

/** Edge softness of Fill / Clear: the envelope's attack share 0–1. */
export function edgeOf(env: Envelope): number {
  const parts = [env.attack, env.hold, env.release, env.gap].map(v => (Number.isFinite(v) ? Math.max(0, v) : 0));
  const sum = parts[0]! + parts[1]! + parts[2]! + parts[3]!;
  return sum > 0 ? parts[0]! / sum : 0;
}

/**
 * Envelope with the attack share `edge` (0 … `MAX_EDGE`); hold, release
 * and gap keep their proportions (they matter again after Through), and an
 * envelope without them gets the rest as hold.
 */
export function withEdge(env: Envelope, edge: number): Envelope {
  const e = Math.min(MAX_EDGE, Math.max(0, Number.isFinite(edge) ? edge : 0));
  const rest = Math.max(0, env.hold) + Math.max(0, env.release) + Math.max(0, env.gap);
  if (!(rest > 0)) return { ...env, attack: e, hold: 1 - e, release: 0, gap: 0 };
  return { ...env, attack: (e * rest) / (1 - e) };
}

// ── Easing curve ─────────────────────────────────────────────────────────────

/** Sorted, finite copies of curve points (`pos` and `value` clamped to 0–1). */
export function cleanCurve(curve: readonly CurvePoint[]): CurvePoint[] {
  const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
  return curve
    .filter(p => Number.isFinite(p.pos) && Number.isFinite(p.value))
    .map(p => ({ pos: clamp01(p.pos), value: clamp01(p.value) }))
    .sort((a, b) => a.pos - b.pos);
}

/** Value of a curve at `t` (linear between points, constant beyond the ends; empty = `t`). */
export function curveValue(curve: readonly CurvePoint[], t: number): number {
  const pts = cleanCurve(curve);
  if (pts.length === 0) return t;
  if (t <= pts[0]!.pos) return pts[0]!.value;
  for (let k = 1; k < pts.length; k++) {
    const a = pts[k - 1]!, b = pts[k]!;
    if (t <= b.pos) {
      const span = b.pos - a.pos;
      return span > 0 ? a.value + ((b.value - a.value) * (t - a.pos)) / span : b.value;
    }
  }
  return pts[pts.length - 1]!.value;
}

/** Easing curve sampled into the engine LUT (entry i at i / (size − 1)). */
export function curveLut(curve: readonly CurvePoint[], size = CURVE_LUT_SIZE): number[] {
  return Array.from({ length: size }, (_, i) => curveValue(curve, i / (size - 1)));
}

/** True when a segment uses a drawn easing curve (at least two points, not a pulse). */
export function usesCurve(seg: Pick<MotionSegment, 'kind' | 'curve'>): boolean {
  return hasEasing(seg.kind) && Array.isArray(seg.curve) && cleanCurve(seg.curve).length >= 2;
}

// ── Expand origins ───────────────────────────────────────────────────────────

/** Origin mode of a segment (absent = handles). */
export function originModeOf(seg: Pick<MotionSegment, 'originMode'>): OriginMode {
  return seg.originMode === 'random' ? 'random' : 'handles';
}

/** Sequence of a segment's handle origins (absent = together). */
export function sequenceOf(seg: Pick<MotionSegment, 'sequence'>): OriginSequence {
  return seg.sequence === 'chain' ? 'chain' : 'together';
}

/** Random origins at once, 1 … `MAX_RANDOM_ORIGINS` (absent = 1). */
export function originCountOf(seg: Pick<MotionSegment, 'originCount'>): number {
  const c = seg.originCount;
  return typeof c === 'number' && Number.isFinite(c) ? Math.min(MAX_RANDOM_ORIGINS, Math.max(1, Math.round(c))) : 1;
}

/** All handle origins of an expand: `origin`, then `origins` in creation order. */
export function expandOrigins(seg: Pick<MotionSegment, 'origin' | 'origins'>): Vec2[] {
  return [seg.origin, ...(seg.origins ?? [])];
}

/** Segment with a further origin at `p` (appended: fires last in a chain). */
export function addOrigin(seg: MotionSegment, p: Vec2): MotionSegment {
  return { ...seg, origins: [...(seg.origins ?? []), { x: p.x, y: p.y }] };
}

/** Segment with origin `index` (0 = `origin`) moved to `p`. */
export function moveOrigin(seg: MotionSegment, index: number, p: Vec2): Partial<MotionSegment> {
  if (index === 0) return { origin: { x: p.x, y: p.y } };
  const origins = [...(seg.origins ?? [])];
  if (index - 1 >= origins.length) return {};
  origins[index - 1] = { x: p.x, y: p.y };
  return { origins };
}

/**
 * Segment without origin `index` (0 = `origin`: the next one takes its
 * place). The last origin stays (an expand always has one); `origins` is
 * dropped when empty so an old-format segment stays old-format.
 */
export function removeOrigin(seg: MotionSegment, index: number): MotionSegment {
  const all = expandOrigins(seg);
  if (all.length <= 1 || index < 0 || index >= all.length) return seg;
  const rest = all.filter((_, i) => i !== index);
  const { origins: _o, ...base } = seg;
  return rest.length > 1 ? { ...base, origin: rest[0]!, origins: rest.slice(1) } : { ...base, origin: rest[0]! };
}

/**
 * Chooses the origin mode. Random always draws a new seed (choosing it
 * again reshuffles, like the pattern Random fold); handles drops the random
 * fields but keeps `originCount` for the next switch.
 */
export function setOriginMode(seg: MotionSegment, mode: OriginMode, seed: number = newPatternSeed()): MotionSegment {
  if (mode === 'random') return { ...seg, originMode: 'random', originSeed: seed };
  const { originMode: _m, originSeed: _s, ...rest } = seg;
  return rest;
}

// ── Selection bounds ─────────────────────────────────────────────────────────

/** Bounding box (min / max) of points; the unit square without points. */
export function pointBounds(points: readonly Vec2[]): { x0: number; y0: number; x1: number; y1: number } {
  if (points.length === 0) return { x0: 0, y0: 0, x1: 1, y1: 1 };
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of points) {
    x0 = Math.min(x0, p.x);
    y0 = Math.min(y0, p.y);
    x1 = Math.max(x1, p.x);
    y1 = Math.max(y1, p.y);
  }
  return { x0, y0, x1, y1 };
}

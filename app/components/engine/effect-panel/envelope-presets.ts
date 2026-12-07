/**
 * Envelope presets and geometry helpers for the effect panel's envelope
 * editor (wireframe variant 2B).
 *
 * Pure functions only: the editor component maps pointer positions to
 * breakpoints and back through these helpers so they stay unit-testable.
 */
import type { Envelope } from '~/utils/effects/types';

// ── Presets ─────────────────────────────────────────────────────────────────

/** The four shape parts of an envelope (everything except `repeat`). */
export type EnvelopeParts = Pick<Envelope, 'attack' | 'hold' | 'release' | 'gap'>;

/** One named envelope shape; applying it keeps the user's `repeat`. */
export interface EnvelopePreset {
  id: string;
  label: string;
  parts: EnvelopeParts;
}

/** Built-in envelope shapes offered by the preset select. */
export const ENVELOPE_PRESETS: readonly EnvelopePreset[] = [
  { id: 'soft-wave', label: 'Soft Wave', parts: { attack: 0.3, hold: 0.1, release: 0.3, gap: 0.3 } },
  { id: 'chase', label: 'Chase', parts: { attack: 0.05, hold: 0.15, release: 0.3, gap: 0.5 } },
  { id: 'pulse', label: 'Pulse', parts: { attack: 0.02, hold: 0.08, release: 0.1, gap: 0.8 } },
  { id: 'single-pass', label: 'Single Pass', parts: { attack: 0.25, hold: 0.25, release: 0.5, gap: 0 } },
  // Shapes for the Pulse kind (every fixture at once, `repeat` times).
  { id: 'blink', label: 'Blink', parts: { attack: 0, hold: 0.5, release: 0, gap: 0.5 } },
  { id: 'breathe', label: 'Breathe', parts: { attack: 0.5, hold: 0, release: 0.5, gap: 0 } },
  { id: 'flash', label: 'Flash', parts: { attack: 0, hold: 0.05, release: 0.35, gap: 0.6 } },
];

/** Absolute tolerance used when comparing normalized parts against presets. */
const MATCH_EPSILON = 0.005;

/**
 * Normalizes the four parts so they sum to 1 (one pass).
 * A degenerate envelope (sum ≤ 0) falls back to a pure gap.
 */
export function normalizeParts(env: EnvelopeParts): EnvelopeParts {
  const parts = [env.attack, env.hold, env.release, env.gap].map(v => (Number.isFinite(v) ? Math.max(0, v) : 0));
  const sum = parts[0]! + parts[1]! + parts[2]! + parts[3]!;
  if (sum <= 0) return { attack: 0, hold: 0, release: 0, gap: 1 };
  return { attack: parts[0]! / sum, hold: parts[1]! / sum, release: parts[2]! / sum, gap: parts[3]! / sum };
}

/** Returns the id of the preset whose (normalized) parts match `env`, else null. */
export function matchEnvelopePreset(env: EnvelopeParts): string | null {
  const n = normalizeParts(env);
  const hit = ENVELOPE_PRESETS.find(p => {
    const pn = normalizeParts(p.parts);
    return Math.abs(pn.attack - n.attack) <= MATCH_EPSILON
      && Math.abs(pn.hold - n.hold) <= MATCH_EPSILON
      && Math.abs(pn.release - n.release) <= MATCH_EPSILON
      && Math.abs(pn.gap - n.gap) <= MATCH_EPSILON;
  });
  return hit ? hit.id : null;
}

/** Returns a fresh envelope with the preset's parts and `env`'s repeat. */
export function applyEnvelopePreset(env: Envelope, presetId: string): Envelope | null {
  const preset = ENVELOPE_PRESETS.find(p => p.id === presetId);
  if (!preset) return null;
  return { ...preset.parts, repeat: env.repeat };
}

// ── Breakpoints ─────────────────────────────────────────────────────────────

/** Breakpoints on 0..1: attack end, hold end, release end (the gap is the rest). */
export type EnvelopeBreakpoints = [number, number, number];

/** Converts an envelope to its three breakpoints within one normalized pass. */
export function envelopeToBreakpoints(env: EnvelopeParts): EnvelopeBreakpoints {
  const n = normalizeParts(env);
  const b1 = n.attack;
  const b2 = b1 + n.hold;
  const b3 = Math.min(1, b2 + n.release);
  return [b1, b2, b3];
}

/**
 * Converts three breakpoints back to a fresh envelope (sum = 1), keeping
 * `repeat`. Breakpoints are clamped to 0..1 and forced into ascending order.
 */
export function breakpointsToEnvelope(points: readonly number[], repeat: number): Envelope {
  const clamp = (v: number) => Math.min(1, Math.max(0, Number.isFinite(v) ? v : 0));
  const b1 = clamp(points[0] ?? 0);
  const b2 = Math.max(b1, clamp(points[1] ?? b1));
  const b3 = Math.max(b2, clamp(points[2] ?? b2));
  return { attack: b1, hold: b2 - b1, release: b3 - b2, gap: 1 - b3, repeat };
}

/**
 * Moves breakpoint `index` (0..2) to `pos`, keeping the order with `minSpacing`
 * to its neighbouring breakpoints. The pass boundaries 0 and 1 act as
 * neighbours without spacing, so attack or gap may reach 0.
 */
export function moveBreakpoint(points: EnvelopeBreakpoints, index: number, pos: number, minSpacing = 0.01): EnvelopeBreakpoints {
  const next: EnvelopeBreakpoints = [...points];
  const lo = index === 0 ? 0 : points[index - 1]! + minSpacing;
  const hi = index === 2 ? 1 : points[index + 1]! - minSpacing;
  // Neighbours closer than the spacing: fall back to a zero-spacing clamp.
  const [min, max] = lo <= hi
    ? [lo, hi]
    : [index === 0 ? 0 : points[index - 1]!, index === 2 ? 1 : points[index + 1]!];
  next[index] = Math.min(max, Math.max(min, pos));
  return next;
}

/**
 * Gap-end handle: dragging it to `end` (< 1) shortens the active part of the
 * pass. All three breakpoints are scaled by `end`, so attack/hold/release keep
 * their proportions and the gap grows. `end` is clamped to `minEnd..1`.
 */
export function scaleBreakpoints(points: EnvelopeBreakpoints, end: number, minEnd = 0.05): EnvelopeBreakpoints {
  const e = Math.min(1, Math.max(minEnd, end));
  return [points[0] * e, points[1] * e, points[2] * e];
}

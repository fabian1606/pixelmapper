/**
 * Timing math of the effect editor (architecture/effect-editor-implementation-plan.md
 * §2.3), shared by steps (chasers), motion and texture. Pure functions; the
 * Rust engine (`rs-engine/core/src/timing.rs`) implements the same math and
 * both are checked against `rs-engine/core/src/timing_vectors.json`.
 *
 *   clock  = beatTime + beatOffset (beat mode) or timeMs (time mode)
 *   c      = clock mod cycle            (cycle 0 = no common restart)
 *   n, p   = floor(c / length), frac(c / length)
 *   loop → p, pingpong → n odd ? 1 − p : p, once-hold → n ≥ 1 ? 1 : p
 */
import type { ChannelChaserConfig, SpeedConfig } from '~/utils/engine/types';
import type { Effect, LayerTiming, Playback } from './types';

// ── Units and sections ────────────────────────────────────────────────────────

/** Unit of a layer's length: beats or milliseconds. */
export type TimeUnit = 'beat' | 'time';

/** Length of one layer section in its unit. */
export interface LayerSection {
  unit: TimeUnit;
  length: number;
}

/** Unit of a speed setting (anything but time mode counts in beats). */
export function speedUnit(speed: SpeedConfig): TimeUnit {
  return speed.mode === 'time' ? 'time' : 'beat';
}

/** Section length of a speed setting in its unit (`beatValue` or `timeMs`). */
export function speedLength(speed: SpeedConfig): number {
  return speed.mode === 'time' ? speed.timeMs : speed.mode === 'beat' ? speed.beatValue : 0;
}

/** Clock of a layer in its own unit (beats incl. offset, or ms). */
export function layerClock(speed: SpeedConfig, beatTime: number, timeMs: number): number {
  return speed.mode === 'time' ? timeMs : beatTime + speed.beatOffset;
}

// ── Progress ──────────────────────────────────────────────────────────────────

/** Progress of a section and its direction (pingpong runs backward on odd passes). */
export interface PlaybackState {
  /** 0–1 within the section. */
  p: number;
  forward: boolean;
}

/** Euclidean modulo (always ≥ 0 for m > 0). */
function mod(x: number, m: number): number {
  return ((x % m) + m) % m;
}

/** Progress state at `clock` for a section of `length` (see file header). */
export function playbackState(clock: number, length: number, cycle: number, playback: Playback): PlaybackState {
  if (!(length > 0) || !Number.isFinite(clock)) return { p: 0, forward: true };
  // Common restart: all layers of one unit start over together.
  const c = cycle > 0 ? mod(clock, cycle) : clock;
  const x = c / length;
  const n = Math.floor(x);
  const p = Math.min(1, Math.max(0, x - n));
  switch (playback) {
    case 'pingpong':
      return mod(n, 2) === 1 ? { p: 1 - p, forward: false } : { p, forward: true };
    case 'once-hold':
      return { p: n >= 1 ? 1 : n < 0 ? 0 : p, forward: true };
    default:
      return { p, forward: true };
  }
}

/** Progress 0–1 of a section (see `playbackState`). */
export function playbackProgress(clock: number, length: number, cycle: number, playback: Playback): number {
  return playbackState(clock, length, cycle, playback).p;
}

/**
 * Progress 0–1 of a layer at the engine's clocks (`beatTime` from the frame
 * message, `timeMs` = elapsed ms since the clock epoch). `cycle` is the
 * effect's common restart length in the layer's unit (0 = none).
 */
export function layerProgress(timing: LayerTiming, cycle: number, beatTime: number, timeMs: number): number {
  return playbackProgress(layerClock(timing.speed, beatTime, timeMs), speedLength(timing.speed), cycle, timing.playback);
}

/**
 * Local progress 0–1 inside an element window `start..end` (progress
 * units), or null outside. Half-open, except that a window ending at 1
 * includes 1 (once-hold keeps its last element).
 */
export function elementProgress(start: number, end: number, p: number): number | null {
  if (!(end > start) || p < start || p > end || (p === end && end < 1)) return null;
  return Math.min(1, Math.max(0, (p - start) / (end - start)));
}

// ── Steps ─────────────────────────────────────────────────────────────────────

/** Where a chaser is inside its steps section. */
export interface StepPosition {
  /** Step shown now. */
  index: number;
  /** Step shown before it in play order (fade source). */
  prev: number;
  /** Time since the step started (in play direction), in the step unit. */
  inStep: number;
}

/**
 * Length of every step in `stepDuration`'s unit: `stepLengths` entries,
 * missing ones = the step duration (negative → 0).
 */
export function chaserStepLengths(chaser: Pick<ChannelChaserConfig, 'stepsCount' | 'stepDuration' | 'stepLengths'>): number[] {
  const fallback = speedLength(chaser.stepDuration);
  return Array.from({ length: chaser.stepsCount }, (_, i) => Math.max(0, chaser.stepLengths?.[i] ?? fallback));
}

/** Start of every step and the section length (sum of the step lengths). */
export function stepStarts(lengths: readonly number[]): { starts: number[]; total: number } {
  const starts: number[] = [];
  let total = 0;
  for (const len of lengths) {
    starts.push(total);
    total += len;
  }
  return { starts, total };
}

/** Step at `clock` for steps of `lengths`; null when the section has no length. */
export function stepPosition(lengths: readonly number[], clock: number, cycle: number, playback: Playback): StepPosition | null {
  const { starts, total } = stepStarts(lengths);
  if (!(total > 0)) return null;
  const { p, forward } = playbackState(clock, total, cycle, playback);
  const pos = p * total;
  const count = lengths.length;
  // Default: the last step with a length (end of the section, once-hold).
  let index = count - 1;
  while (index > 0 && !(lengths[index]! > 0)) index--;
  for (let i = 0; i < count; i++) {
    const len = lengths[i]!;
    if (len > 0 && pos >= starts[i]! && pos < starts[i]! + len) {
      index = i;
      break;
    }
  }
  const len = lengths[index]!;
  const start = starts[index]!;
  const inStep = forward ? pos - start : start + len - pos;
  // Previous step in play order, skipping steps without a length; loop
  // wraps, pingpong/once-hold stop at the section edge (no fade there).
  let prev = index;
  let j = index;
  for (let k = 0; k < count; k++) {
    if (playback === 'loop') j = (j + count - 1) % count;
    else if (forward) { if (j === 0) break; j--; }
    else { if (j + 1 >= count) break; j++; }
    if (lengths[j]! > 0) {
      prev = j;
      break;
    }
  }
  return { index, prev, inStep: Math.min(len, Math.max(0, inStep)) };
}

/** Step of a chaser at the engine's clocks; null = static (no section). */
export function chaserStepPosition(chaser: ChannelChaserConfig, beatTime: number, timeMs: number): StepPosition | null {
  const clock = layerClock(chaser.stepDuration, beatTime, timeMs);
  return stepPosition(chaserStepLengths(chaser), clock, chaser.cycle ?? 0, chaser.playback ?? 'loop');
}

// ── Section lengths and the common cycle ──────────────────────────────────────

/** Section of a layer timing (its speed's unit and length). */
export function timingSection(timing: LayerTiming): LayerSection {
  return { unit: speedUnit(timing.speed), length: speedLength(timing.speed) };
}

/**
 * Steps section of a chaser (sum of the step lengths), or null when the
 * steps are static (stopped or a single step) and take no part in the cycle.
 */
export function chaserSection(chaser: ChannelChaserConfig): LayerSection | null {
  if (!chaser.isPlaying || chaser.stepsCount <= 1) return null;
  const { total } = stepStarts(chaserStepLengths(chaser));
  return total > 0 ? { unit: speedUnit(chaser.stepDuration), length: total } : null;
}

/**
 * Length of a chaser's own steps section (`chaserSection(c)?.length ?? 0`,
 * without allocations): what the channels packet sends as `section` (v4)
 * for the engine's effect cycles.
 */
export function chaserSectionLength(chaser: Pick<ChannelChaserConfig, 'isPlaying' | 'stepsCount' | 'stepDuration' | 'stepLengths'>): number {
  if (!chaser.isPlaying || chaser.stepsCount <= 1) return 0;
  const fallback = speedLength(chaser.stepDuration);
  const lengths = chaser.stepLengths;
  // Same order and operations as `stepStarts(chaserStepLengths(c)).total`.
  let total = 0;
  for (let i = 0; i < chaser.stepsCount; i++) total += Math.max(0, lengths?.[i] ?? fallback);
  return total > 0 ? total : 0;
}

/**
 * Sections taking part in an effect's common cycle: the steps (when they
 * play) and the motion/texture layers that have elements. Empty layers do
 * not count, so they never cut the others.
 */
export function effectSections(effect: Pick<Effect, 'motion' | 'texture'>, steps?: ChannelChaserConfig | null): LayerSection[] {
  const sections: LayerSection[] = [];
  const stepsSection = steps ? chaserSection(steps) : null;
  if (stepsSection) sections.push(stepsSection);
  if (effect.motion.items.length > 0) sections.push(timingSection(effect.motion.timing));
  if (effect.texture.items.length > 0) sections.push(timingSection(effect.texture.timing));
  return sections.filter(s => s.length > 0);
}

/** Common cycle of `unit`: the longest section with that unit (0 = none). */
export function cycleFor(sections: readonly LayerSection[], unit: TimeUnit): number {
  return sections.reduce((max, s) => (s.unit === unit ? Math.max(max, s.length) : max), 0);
}

/**
 * Common restart length of an effect in `unit` (plan §2.3): what the host
 * writes into `ChannelChaserConfig.cycle` (unit of `stepDuration`) and what
 * `buildEffectsBin` sends for the motion and texture timings.
 */
export function effectCycle(effect: Pick<Effect, 'motion' | 'texture'>, steps: ChannelChaserConfig | null | undefined, unit: TimeUnit): number {
  return cycleFor(effectSections(effect, steps), unit);
}

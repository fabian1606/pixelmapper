/**
 * Chaser records: the fields of a `ChannelChaserConfig` the channels packet
 * (0x15) encodes, as numbers in a `Float32Array`, so the engine store can
 * tell cheaply (and without any reactivity) whether a channel's chaser
 * changed since it was last sent to the engine.
 *
 * Record layout (one f32 slot each; integers are stored as is, floats as
 * the f32 the packet carries, so "record differs" ⇔ "packet bytes may
 * differ"):
 *   0 stepsCount, 1 activeEditStep, 2 isPlaying, 3 stepDuration mode,
 *   4–6 stepDuration timeMs / beatValue / beatOffset, 7 fadeDuration mode,
 *   8–10 fadeDuration timeMs / beatValue / beatOffset, 11 playback,
 *   12 cycle (max(0, cycle ?? 0)), 13 own section (`chaserSectionLength`),
 *   14 length count n, 15 … 15+n−1 step lengths, then stepsCount step
 *   values (`?? 0`).
 *
 * The slots before the step values are the chaser's *timing* (everything
 * the effect cycles and the engine's timing table depend on); a change
 * there is reported separately from a value change.
 */
import type { ChannelChaserConfig, SpeedConfig } from '~/utils/engine/types';
import { sliceLength } from '~/utils/connectors/chaser-groups';
import { chaserSectionLength } from '~/utils/effects/timing';

// ── Constants ───────────────────────────────────

/** Speed mode ids of the packet (`binary-encoder.ts`). */
const SPEED_MODE_ID: Record<string, number> = { time: 0, beat: 1 };
/** Playback ids of the packet. */
const PLAYBACK_ID: Record<string, number> = { 'loop': 0, 'pingpong': 1, 'once-hold': 2 };
/** Slots before the step lengths. */
const HEAD = 15;
/** Slot of the length count. */
const LENGTHS = 14;
/** Slot of the active edit step (not part of the timing). */
const ACTIVE = 1;

/** Result bits of `diffRecord`. */
export const RECORD_SAME = 0;
/** The step values (or the active edit step) differ. */
export const RECORD_VALUES = 1;
/** Timing fields differ (steps, playing, durations, playback, cycle, lengths). */
export const RECORD_TIMING = 2;

// ── Helpers ─────────────────────────────────────

/** Step lengths the packet sends (`stepLengths.slice(0, min(255, stepsCount))`). */
function lengthCount(c: ChannelChaserConfig): number {
  const lengths = c.stepLengths;
  return lengths ? sliceLength(lengths.length, Math.min(255, c.stepsCount)) : 0;
}

/** Number of value slots (the packet writes `stepsCount` values; bogus counts count as 0). */
function valueCount(c: ChannelChaserConfig): number {
  const n = c.stepsCount;
  return n > 0 && n <= 0xffff ? Math.floor(n) : 0;
}

/** Record length of `c` in slots. */
export function recordLength(c: ChannelChaserConfig): number {
  return HEAD + lengthCount(c) + valueCount(c);
}

/** True when the f32 slot holds `v` (NaN equals NaN). */
function same(slot: number, v: number): boolean {
  return slot === v || (slot !== slot && v !== v);
}

/** f32 of a number (non-numbers as NaN, like `DataView.setFloat32`). */
const f32 = (v: unknown): number => Math.fround(v as number);

// ── Write / compare ─────────────────────────────

/** Writes the speed fields at `at` (4 slots). */
function writeSpeed(a: Float32Array, at: number, s: SpeedConfig): void {
  a[at] = SPEED_MODE_ID[s.mode] ?? 0;
  a[at + 1] = s.timeMs;
  a[at + 2] = s.beatValue;
  a[at + 3] = s.beatOffset;
}

/** True when the speed fields at `at` equal `s`. */
function sameSpeed(a: Float32Array, at: number, s: SpeedConfig): boolean {
  return a[at] === (SPEED_MODE_ID[s.mode] ?? 0)
    && same(a[at + 1]!, f32(s.timeMs))
    && same(a[at + 2]!, f32(s.beatValue))
    && same(a[at + 3]!, f32(s.beatOffset));
}

/** Writes the record of `c` at `at` (`recordLength(c)` slots). */
export function writeRecord(a: Float32Array, at: number, c: ChannelChaserConfig): void {
  const n = lengthCount(c);
  const steps = valueCount(c);
  a[at] = c.stepsCount;
  a[at + ACTIVE] = c.activeEditStep;
  a[at + 2] = c.isPlaying ? 1 : 0;
  writeSpeed(a, at + 3, c.stepDuration);
  writeSpeed(a, at + 7, c.fadeDuration);
  a[at + 11] = PLAYBACK_ID[c.playback ?? 'loop'] ?? 0;
  a[at + 12] = Math.max(0, c.cycle ?? 0);
  a[at + 13] = chaserSectionLength(c);
  a[at + LENGTHS] = n;
  const lengths = c.stepLengths;
  for (let i = 0; i < n; i++) a[at + HEAD + i] = lengths![i]!;
  const values = c.stepValues;
  const v0 = at + HEAD + n;
  for (let i = 0; i < steps; i++) a[v0 + i] = values[i] ?? 0;
}

/**
 * Fast exact check: true when the record at `at` (of `len` slots) holds
 * exactly `c` (plain `!==` compares, no NaN handling — a NaN reads as a
 * difference, which `diffRecord` then settles). The hot path of a full
 * scan: one call per channel, no allocations, no helper calls in the common
 * case (no own step lengths).
 */
export function matchesRecord(a: Float32Array, at: number, len: number, c: ChannelChaserConfig): boolean {
  const steps = c.stepsCount;
  const lengths = c.stepLengths;
  const n = lengths === undefined ? 0 : lengthCount(c);
  const vc = steps > 0 && steps <= 0xffff ? Math.floor(steps) : 0;
  if (HEAD + n + vc !== len) return false;
  const sd = c.stepDuration;
  const fd = c.fadeDuration;
  const pb = c.playback;
  const cycle = c.cycle;
  if (a[at] !== Math.fround(steps)
    || a[at + 1] !== Math.fround(c.activeEditStep)
    || a[at + 2] !== (c.isPlaying ? 1 : 0)
    || a[at + 3] !== (sd.mode === 'beat' ? 1 : 0)
    || a[at + 4] !== Math.fround(sd.timeMs)
    || a[at + 5] !== Math.fround(sd.beatValue)
    || a[at + 6] !== Math.fround(sd.beatOffset)
    || a[at + 7] !== (fd.mode === 'beat' ? 1 : 0)
    || a[at + 8] !== Math.fround(fd.timeMs)
    || a[at + 9] !== Math.fround(fd.beatValue)
    || a[at + 10] !== Math.fround(fd.beatOffset)
    || a[at + 11] !== (pb === undefined || pb === 'loop' ? 0 : pb === 'pingpong' ? 1 : pb === 'once-hold' ? 2 : 0)
    || a[at + 12] !== (cycle === undefined ? 0 : Math.fround(Math.max(0, cycle)))
    || a[at + 13] !== Math.fround(chaserSectionLength(c))) return false;
  let o = at + HEAD;
  for (let i = 0; i < n; i++, o++) if (a[o] !== Math.fround(lengths![i]!)) return false;
  const values = c.stepValues;
  for (let i = 0; i < vc; i++, o++) {
    const v = values[i];
    if (a[o] !== (v === undefined ? 0 : Math.fround(v))) return false;
  }
  return true;
}

/**
 * Compares the record at `at` with `c` (whose length must equal the
 * stored one: the caller checks `recordLength`). Returns `RECORD_SAME`, or
 * the bits of what differs (`RECORD_VALUES`, `RECORD_TIMING`).
 */
export function diffRecord(a: Float32Array, at: number, c: ChannelChaserConfig): number {
  let out = RECORD_SAME;
  if (!same(a[at]!, f32(c.stepsCount))
    || a[at + 2] !== (c.isPlaying ? 1 : 0)
    || !sameSpeed(a, at + 3, c.stepDuration)
    || !sameSpeed(a, at + 7, c.fadeDuration)
    || a[at + 11] !== (PLAYBACK_ID[c.playback ?? 'loop'] ?? 0)
    || !same(a[at + 12]!, f32(Math.max(0, c.cycle ?? 0)))
    || !same(a[at + 13]!, f32(chaserSectionLength(c)))) {
    out |= RECORD_TIMING;
  }
  const n = a[at + LENGTHS]!;
  const lengths = c.stepLengths;
  for (let i = 0; i < n && !(out & RECORD_TIMING); i++) {
    if (!same(a[at + HEAD + i]!, f32(lengths![i]))) out |= RECORD_TIMING;
  }
  if (!same(a[at + ACTIVE]!, f32(c.activeEditStep))) out |= RECORD_VALUES;
  const steps = valueCount(c);
  const values = c.stepValues;
  const v0 = at + HEAD + n;
  for (let i = 0; i < steps; i++) {
    if (!same(a[v0 + i]!, f32(values[i] ?? 0))) { out |= RECORD_VALUES; break; }
  }
  return out;
}

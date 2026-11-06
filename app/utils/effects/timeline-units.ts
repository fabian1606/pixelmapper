/**
 * Units, formatters and ruler ticks of the effect timeline
 * (architecture/effect-editor-implementation-plan.md §4.4).
 *
 * A timeline axis counts in the unit of the active tab's layer: beats
 * ('beat') or milliseconds ('time'). Layers in the other unit are converted
 * at the current BPM (same rule as `length_in_unit` in
 * `rs-engine/core/src/timing.rs`). Pure functions, no Vue.
 */
import type { SpeedConfig } from '~/utils/engine/types';
import type { TimeUnit } from './timing';

// ── Constants ────────────────────────────────────────────────────────────────

/** Beats per bar of the ruler (4/4). */
export const BEATS_PER_BAR = 4;

/** Finest snap grid in beats (plan D11: 1/16 beat). */
export const SNAP_GRID_BEATS = 1 / 16;

/** BPM used when the caller has none (or an invalid one). */
const FALLBACK_BPM = 120;

// ── Conversion ───────────────────────────────────────────────────────────────

/** Valid BPM (> 0), otherwise the fallback. */
function safeBpm(bpm: number): number {
  return Number.isFinite(bpm) && bpm > 0 ? bpm : FALLBACK_BPM;
}

/** Milliseconds of one beat at `bpm`. */
export function msPerBeat(bpm: number): number {
  return 60000 / safeBpm(bpm);
}

/** Factor that converts a length in `from` into `to` at `bpm` (1 for the same unit). */
export function unitFactor(from: TimeUnit, to: TimeUnit, bpm: number): number {
  if (from === to) return 1;
  return from === 'beat' ? msPerBeat(bpm) : 1 / msPerBeat(bpm);
}

/** Converts a length in `from` into `to` at `bpm`. */
export function convertLength(value: number, from: TimeUnit, to: TimeUnit, bpm: number): number {
  return value * unitFactor(from, to, bpm);
}

/** Length of a speed setting in `unit` (fade durations may use another mode than the steps). */
export function speedLengthIn(speed: SpeedConfig, unit: TimeUnit, bpm: number): number {
  const own: TimeUnit = speed.mode === 'time' ? 'time' : 'beat';
  const value = own === 'time' ? speed.timeMs : speed.beatValue;
  return convertLength(Math.max(0, value || 0), own, unit, bpm);
}

/** 1/16-beat snap grid step in `unit` (plan D11). */
export function gridStep(unit: TimeUnit, bpm: number): number {
  return convertLength(SNAP_GRID_BEATS, 'beat', unit, bpm);
}

// ── Formatters ───────────────────────────────────────────────────────────────

/**
 * Position in beats as "Bar.Beat", 1-based ("1.1" = start, "8.2" = second
 * beat of bar 8). Negative and non-finite values count as 0.
 */
export function formatBarBeat(beats: number, beatsPerBar = BEATS_PER_BAR): string {
  const b = Number.isFinite(beats) && beats > 0 ? beats : 0;
  // Tiny epsilon so 3.9999999 (float noise) shows as the next beat.
  const whole = Math.floor(b + 1e-9);
  return `${Math.floor(whole / beatsPerBar) + 1}.${(whole % beatsPerBar) + 1}`;
}

/** Milliseconds as seconds with one decimal ("12.5s"). */
export function formatSeconds(ms: number, decimals = 1): string {
  const s = Number.isFinite(ms) && ms > 0 ? ms / 1000 : 0;
  return `${s.toFixed(decimals)}s`;
}

/** Position in `unit` formatted for the timeline header (Bar.Beat or seconds). */
export function formatPosition(value: number, unit: TimeUnit): string {
  return unit === 'time' ? formatSeconds(value) : formatBarBeat(value);
}

// ── Ruler ────────────────────────────────────────────────────────────────────

/** One ruler tick on the timeline axis. */
export interface RulerTick {
  /** Axis position in the timeline unit. */
  pos: number;
  /** Bar start (beat unit) or whole second (time unit): drawn taller, labelled. */
  major: boolean;
  /** "3" for a bar, "3.2" for a beat, "1.5s" for seconds; empty for minor ticks without a label. */
  label: string;
}

/** Candidate tick steps: beats (1/16 beat … 64 bars) and ms (10 ms … 60 s). */
const BEAT_STEPS = [SNAP_GRID_BEATS, 0.125, 0.25, 0.5, 1, 2, 4, 8, 16, 32, 64, 128, 256];
const TIME_STEPS = [10, 25, 50, 100, 250, 500, 1000, 2000, 5000, 10000, 30000, 60000];

/**
 * Tick step of the ruler: the smallest candidate step ≥ `minStep` (axis
 * units; default every beat / every 500 ms). The timeline also snaps to it,
 * so the grid always matches the ticks the user sees.
 */
export function rulerStep(unit: TimeUnit, minStep = 0): number {
  const candidates = unit === 'time' ? TIME_STEPS : BEAT_STEPS;
  const want = minStep > 0 ? minStep : unit === 'time' ? 500 : 1;
  return candidates.find(s => s >= want - 1e-12) ?? candidates[candidates.length - 1]!;
}

/**
 * Ticks from 0 to `total` (inclusive), thinned by `minStep` (see
 * `rulerStep`). `from`/`to` limit the ticks to a visible range (zoom).
 */
export function rulerTicks(total: number, unit: TimeUnit, minStep = 0, from = 0, to = total): RulerTick[] {
  if (!(total > 0)) return [];
  const step = rulerStep(unit, minStep);
  const ticks: RulerTick[] = [];
  const first = Math.max(0, Math.ceil(from / step - 1e-9));
  const last = Math.floor(Math.min(total, to) / step + 1e-9);
  for (let i = first; i <= last; i++) {
    const pos = i * step;
    if (unit === 'time') {
      const major = Math.abs(pos / 1000 - Math.round(pos / 1000)) < 1e-9;
      ticks.push({ pos, major, label: major || step >= 1000 ? formatSeconds(pos, 0) : '' });
    }
    else {
      const onBeat = Math.abs(pos - Math.round(pos)) < 1e-9;
      const major = onBeat && Math.round(pos) % BEATS_PER_BAR === 0;
      const bar = Math.floor(Math.round(pos) / BEATS_PER_BAR) + 1;
      ticks.push({ pos, major, label: major ? String(bar) : onBeat ? formatBarBeat(pos) : '' });
    }
  }
  return ticks;
}

/**
 * Chaser timing of a values layer (preset-layers plan §2.2): the timing
 * every channel of the category shares, and the cheap field-by-field
 * comparison `abstract-values.ts` uses (no stringify per channel).
 */
import type { ChannelChaserConfig, SpeedConfig } from '~/utils/engine/types';
import type { LayerValues } from './types';

// ── Timing ───────────────────────────────────────────────────────────────────

/** True when two speed configs are equal (field by field). */
function sameSpeed(a: SpeedConfig | undefined, b: SpeedConfig | undefined): boolean {
  if (!a || !b) return a === b;
  return a.mode === b.mode && a.timeMs === b.timeMs && a.beatValue === b.beatValue && a.beatOffset === b.beatOffset;
}

/** True when two number lists are equal (absent = empty). */
function sameList(a: readonly number[] | undefined, b: readonly number[] | undefined): boolean {
  const x = a ?? [];
  const y = b ?? [];
  if (x.length !== y.length) return false;
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}

/** True when two multi-step chasers share their timing (values ignored). */
export function sameTiming(a: ChannelChaserConfig, b: ChannelChaserConfig): boolean {
  return a.stepsCount === b.stepsCount
    && a.isPlaying === b.isPlaying
    && sameSpeed(a.stepDuration, b.stepDuration)
    && sameSpeed(a.fadeDuration, b.fadeDuration)
    && sameList(a.stepLengths, b.stepLengths)
    && (a.playback ?? 'loop') === (b.playback ?? 'loop')
    && (a.cycle ?? 0) === (b.cycle ?? 0);
}

/** Default beat speed of a chaser without a config. */
function defaultSpeed(beatValue: number): SpeedConfig {
  return { mode: 'beat', timeMs: 1000, beatValue, beatOffset: 0 };
}

/** Shared timing of the layer from a reference config (deep copy, `stepsCount` = `count`). */
export function timingOf(cfg: ChannelChaserConfig | undefined, count: number): LayerValues['chaser'] {
  const out: LayerValues['chaser'] = {
    stepsCount: count,
    activeEditStep: 0,
    isPlaying: cfg?.isPlaying ?? false,
    stepDuration: cfg?.stepDuration ? { ...cfg.stepDuration } : defaultSpeed(1),
    fadeDuration: cfg?.fadeDuration ? { ...cfg.fadeDuration } : defaultSpeed(0),
  };
  if (cfg?.stepLengths) out.stepLengths = [...cfg.stepLengths];
  if (cfg?.playback) out.playback = cfg.playback;
  if (cfg?.cycle !== undefined) out.cycle = cfg.cycle;
  return out;
}

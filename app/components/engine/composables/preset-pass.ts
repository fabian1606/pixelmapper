/**
 * Length of "one pass" of a preset (live buttons, duration 'once'; plan §4.1).
 *
 * One pass is the longest section among the preset's animated layers:
 * - motion / texture of every effect row with items: the layer's timing
 *   (`speed.beatValue` beats in beat mode, `speed.timeMs` in time mode);
 * - steps of every animated channel snapshot (more than one step): the sum
 *   of `stepLengths`, or `stepsCount × stepDuration` (beats or ms by the
 *   step duration's mode).
 * Beats are converted with the current BPM, like `cycleMs`.
 */
import type { Preset } from '~/utils/engine/preset-types';
import type { ChannelChaserConfig, SpeedConfig } from '~/utils/engine/types';
import type { LayerTiming } from '~/utils/effects/types';
import { beatMs, cycleMs } from '~/utils/live/button-actions';

/** Section length of one layer timing in ms. */
function layerMs(timing: LayerTiming, bpm: number): number {
  return cycleMs(timing.speed, bpm);
}

/** Converts a length in `speed`'s unit (beats or ms) to ms. */
function unitMs(length: number, speed: SpeedConfig, bpm: number): number {
  const v = Math.max(0, length);
  return speed.mode === 'time' ? v : v * beatMs(bpm);
}

/** Steps section of a chaser in ms (0 when it does not animate). */
export function stepsSectionMs(cfg: ChannelChaserConfig, bpm: number): number {
  if (cfg.stepsCount <= 1) return 0;
  // Default length of a step in the step duration's unit; steps without an
  // own `stepLengths` entry fall back to it.
  const fallback = cfg.stepDuration.mode === 'time' ? cfg.stepDuration.timeMs : cfg.stepDuration.beatValue;
  let total = 0;
  for (let i = 0; i < cfg.stepsCount; i++) total += Math.max(0, cfg.stepLengths?.[i] ?? fallback);
  return unitMs(total, cfg.stepDuration, bpm);
}

/** One pass of a (resolved) preset in ms; one beat when nothing animates. */
export function presetPassLengthMs(preset: Preset, bpm: number): number {
  const sections: number[] = [];
  for (const row of preset.categories) {
    const effect = row.effect;
    if (effect?.motion.items.length) sections.push(layerMs(effect.motion.timing, bpm));
    if (effect?.texture.items.length) sections.push(layerMs(effect.texture.timing, bpm));
    for (const ch of row.channels) {
      if (ch.chaserConfig) sections.push(stepsSectionMs(ch.chaserConfig, bpm));
    }
  }
  const longest = Math.max(0, ...sections);
  return longest > 0 ? longest : beatMs(bpm);
}

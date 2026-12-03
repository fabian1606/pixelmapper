/**
 * Playhead of the effect timeline from the engine clock (plan §4.4, D4):
 * the axis position (active unit's clock modulo the total), the progress of
 * every layer (same math as the engine, `timing.ts`) and the header label.
 * Pure; `use-effect-clock.ts` feeds it on animation frames.
 */
import type { ChannelChaserConfig } from '~/utils/engine/types';
import { chaserStepPosition, layerProgress } from './timing';
import { axisPlayhead } from './timeline-layout';
import type { TimelineLayout } from './timeline-layout';
import { formatPosition, msPerBeat } from './timeline-units';
import type { EffectLayer } from './types';

/** Engine clock: beats and ms since the clock epoch. */
export interface ClockReading {
  beatTime: number;
  timeMs: number;
}

/** Playhead of one layer. */
export interface LayerPlayhead {
  layer: EffectLayer;
  /** Progress 0–1 within the layer section, as the engine renders it. */
  progress: number;
  /** Axis position of this layer's own clock; null when it lies past the total. */
  axis: number | null;
  /** Layer counts in the other unit (no shared playhead, plan §4.4). */
  foreignUnit: boolean;
  /** Steps: index of the step shown now (null when static / other layers). */
  stepIndex: number | null;
}

/** Playhead state of the whole timeline. */
export interface TimelinePlayhead {
  /** Axis position in the layout unit (shared by all layers of that unit). */
  axis: number;
  /** "Bar.Beat" or seconds for the header. */
  label: string;
  /** Playhead of the first group of each layer. */
  layers: Record<EffectLayer, LayerPlayhead>;
  /** Playhead of every group, by `TimelineLayer.key`. */
  groups: Record<string, LayerPlayhead>;
}

/** Euclidean modulo. */
function mod(x: number, m: number): number {
  return ((x % m) + m) % m;
}

/**
 * Advances a clock reading by `dtMs` at `bpm`, so the playhead moves
 * smoothly between engine frames. `dtMs` is clamped to [0, maxMs] so a
 * stalled worker does not let the playhead run away.
 */
export function extrapolateClock(clock: ClockReading, dtMs: number, bpm: number, maxMs = 100): ClockReading {
  const dt = Math.min(maxMs, Math.max(0, Number.isFinite(dtMs) ? dtMs : 0));
  return { beatTime: clock.beatTime + dt / msPerBeat(bpm), timeMs: clock.timeMs + dt };
}

/** Computes the playhead of every layer of a layout at `clock`. */
export function computePlayhead(
  layout: TimelineLayout,
  steps: ChannelChaserConfig | null | undefined,
  clock: ClockReading,
): TimelinePlayhead {
  const axis = axisPlayhead(layout, clock.beatTime, clock.timeMs);
  const layers = {} as Record<EffectLayer, LayerPlayhead>;
  const groups: Record<string, LayerPlayhead> = {};
  for (const l of layout.layers) {
    let progress = 0;
    let stepIndex: number | null = null;
    if (l.layer === 'steps') {
      // Steps of a further category (all channels) run on their own chaser.
      const chaser = l.chaser ?? steps;
      if (chaser && l.hasContent) {
        const pos = chaserStepPosition({ ...chaser, cycle: l.cycle }, clock.beatTime, clock.timeMs);
        stepIndex = pos?.index ?? null;
        progress = layerProgress(
          { speed: { ...chaser.stepDuration, beatValue: l.length, timeMs: l.length }, playback: l.playback },
          l.cycle, clock.beatTime, clock.timeMs,
        );
      }
    }
    else if (l.timing) {
      progress = layerProgress(l.timing, l.hasContent ? l.cycle : 0, clock.beatTime, clock.timeMs);
    }
    // Same-unit layers share the axis playhead; others run on their own period.
    let own: number | null = axis;
    if (l.foreignUnit) {
      const raw = l.unit === 'time' ? clock.timeMs : clock.beatTime;
      own = l.period > 0 ? mod(raw, l.period) * l.factor : null;
      if (own !== null && own > layout.total) own = null;
    }
    const head: LayerPlayhead = { layer: l.layer, progress, axis: own, foreignUnit: l.foreignUnit, stepIndex };
    groups[l.key] = head;
    if (l.main) layers[l.layer] ??= head;
  }
  return { axis, label: formatPosition(axis, layout.unit), layers, groups };
}

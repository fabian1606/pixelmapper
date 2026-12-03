/**
 * Snapping in the effect timeline (design rule 27, plan D11): a 1/16-beat
 * grid plus the start and end of every element of every layer (originals
 * and their repetitions as drawn) — of every group and, with "all channels",
 * of every category, so off-beat elements snap to each other. Alt disables
 * snapping. Pure helpers on the axis of a `TimelineLayout`.
 */
import type { TimelineLayout } from './timeline-layout';
import { projectSpan } from './timeline-layout';
import { gridStep } from './timeline-units';
import type { EffectLayer } from './types';

/** A position the dragged edge may snap to. */
export interface SnapTarget {
  /** Axis position in the layout unit. */
  value: number;
  /** Grid line or element edge (element edges show a guide line). */
  kind: 'grid' | 'element';
  /** Element edges: the owning layer and element id. */
  layer?: EffectLayer;
  id?: string;
  /** Element edges: key of the owning group (`TimelineLayer.key`). */
  group?: string;
}

/** Result of `snap`: the (possibly unchanged) value and the target it snapped to. */
export interface SnapResult {
  value: number;
  target: SnapTarget | null;
}

/** Options of `snapTargets`. */
export interface SnapTargetOptions {
  /** Element being dragged: its own edges are no targets. */
  exclude?: { layer: EffectLayer; id: string };
  /** Include the 1/16-beat grid (default true). */
  grid?: boolean;
}

/**
 * Snap targets of a layout: element edges of all visible passes (incl.
 * ghost copies, without once-hold continuations) and the grid, sorted by
 * value. Layer section edges (pass starts/ends) count as element edges too.
 */
export function snapTargets(layout: TimelineLayout, options: SnapTargetOptions = {}): SnapTarget[] {
  const out: SnapTarget[] = [];
  // Edges are not merged across owners: a drag filters its own edges out
  // afterwards (`dragSnapTargets`), and a merged edge could hide another
  // element's edge at the same spot.
  const addEdge = (value: number, group: string, layer: EffectLayer, id?: string) => {
    out.push({ value, kind: 'element', layer, id, group });
  };

  for (const layer of layout.layers) {
    for (const pass of layer.passes) {
      if (pass.kind !== 'pass') continue;
      // Section edges of the layer (where a pass starts or is cut).
      if (!pass.clipStart) addEdge(pass.start, layer.key, layer.layer);
      if (!pass.clipEnd) addEdge(pass.end, layer.key, layer.layer);
      for (const block of layer.blocks) {
        if (options.exclude && options.exclude.layer === layer.layer && options.exclude.id === block.id) continue;
        const span = projectSpan(pass, block.start, block.end);
        if (!span) continue;
        addEdge(span.start, layer.key, layer.layer, block.id);
        addEdge(span.end, layer.key, layer.layer, block.id);
      }
    }
  }

  if (options.grid !== false) {
    const step = gridStep(layout.unit, layout.bpm);
    if (step > 0) {
      const count = Math.floor(layout.total / step + 1e-9);
      for (let i = 0; i <= count; i++) out.push({ value: i * step, kind: 'grid' });
    }
  }
  return out.sort((a, b) => a.value - b.value);
}

/**
 * Snaps `value` to the nearest target within `threshold` (axis units).
 * `altKey` disables snapping. On equal distance an element edge wins over
 * a grid line, so the guide line shows.
 */
export function snap(value: number, targets: readonly SnapTarget[], threshold: number, altKey = false): SnapResult {
  if (altKey || !(threshold > 0)) return { value, target: null };
  let best: SnapTarget | null = null;
  let bestDist = Infinity;
  for (const t of targets) {
    const d = Math.abs(t.value - value);
    if (d > threshold) continue;
    const better = d < bestDist - 1e-12 || (Math.abs(d - bestDist) <= 1e-12 && t.kind === 'element' && best?.kind === 'grid');
    if (better) {
      best = t;
      bestDist = d;
    }
  }
  return best ? { value: best.value, target: best } : { value, target: null };
}

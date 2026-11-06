/**
 * Pure drag math of the effect timeline (design rules 23–27, plan Phase 4).
 *
 * A drag is computed from its start snapshot on every pointer move: the
 * pointer's axis delta is applied to the dragged edge(s) as they were drawn
 * at the start, snapped (ruler grid + element edges; the header toggle
 * switches snapping, Alt inverts it for one drag) and
 * converted back to layer progress through the original pass the drag began
 * on. The result is an edit of the effect (motion/texture) or a chaser patch
 * factory (steps); the caller previews it and commits it once on release
 * (rule 30). Edits are functions of the base effect because the first edit
 * of a sub-selection runs on a split-off copy (same element ids).
 */
import type { ChannelChaserConfig } from '~/utils/engine/types';
import { moveElement, resizeElement } from '~/utils/effects/effect-edits';
import type { ItemLayer } from '~/utils/effects/effect-edits';
import { dragStepBoundary, resizeStep } from '~/utils/effects/step-edits';
import type { ChaserPatch } from '~/utils/effects/step-edits';
import { axisToProgress, progressToAxis, snap } from '~/utils/effects/timeline-layout';
import type { LayerPass, SnapTarget, TimelineLayer, TimelineLayout } from '~/utils/effects/timeline-layout';
import { chaserStepLengths, stepStarts } from '~/utils/effects/timing';
import { gridStep } from '~/utils/effects/timeline-units';
import type { Effect, EffectLayer } from '~/utils/effects/types';

// ── Types ────────────────────────────────────────────────────────────────────

/** What is being dragged. */
export type DragTarget =
  /** Body of a motion segment or texture (rule 23). */
  | { kind: 'move'; layer: ItemLayer; id: string }
  /** Start or end edge of a motion segment or texture (rule 23). */
  | { kind: 'edge'; layer: ItemLayer; id: string; edge: 'start' | 'end' }
  /** Shared boundary between step `boundary − 1` and step `boundary` (rule 25). */
  | { kind: 'step-boundary'; boundary: number }
  /** End of the last step: changes its length and the section (D6). */
  | { kind: 'step-end'; index: number };

/** Snapshot taken when the drag starts. */
export interface DragStart {
  target: DragTarget;
  /** Layout at drag start (positions are converted through it). */
  layout: TimelineLayout;
  /** Original pass the drag started on. */
  pass: LayerPass;
  /** Pointer axis position at drag start. */
  axis0: number;
  /** Effect of the dragged element's group at drag start (motion/texture drags). */
  effect: Effect;
  /** Representative steps chaser at drag start (steps drags). */
  steps: ChannelChaserConfig | null;
}

/** One pointer frame of a drag. */
export interface DragFrame {
  /** Pointer axis position (unclamped). */
  axis: number;
  /** Snapping on (header toggle, inverted while Alt is held). */
  snap: boolean;
  /** Snap distance to element edges in axis units. */
  threshold: number;
  /** Grid step in axis units (the visible ruler ticks); 0 = no grid. */
  grid: number;
  /** Display row under the pointer (moves only). */
  row?: number;
}

/** Result of one drag frame. */
export interface DragResult {
  /** Edit of the effect (motion/texture drags), applied to the effect being edited. */
  edit?: (base: Effect) => Effect;
  /** Patch per steps chaser (steps drags); values differ per channel, lengths do not. */
  stepPatch?: (chaser: ChannelChaserConfig) => ChaserPatch;
  /** Axis position of the snap guide (element edges only), or null. */
  guide: number | null;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Layer of a drag target. */
export function dragLayer(target: DragTarget): EffectLayer {
  return target.kind === 'step-boundary' || target.kind === 'step-end' ? 'steps' : target.layer;
}

/** Timeline group of a drag target: the steps, or the motion/texture group holding the element. */
export function dragGroup(layout: TimelineLayout, target: DragTarget): TimelineLayer {
  const layer = dragLayer(target);
  if (layer === 'steps') return layout.layers.find(l => l.main && l.layer === 'steps')!;
  const id = (target as { id: string }).id;
  return layout.layers.find(l => l.main && l.layer === layer && l.blocks.some(b => b.id === id))
    ?? layout.layers.find(l => l.main && l.layer === layer)!;
}

/**
 * Snap targets usable by this drag: without the dragged element's own
 * edges, and for steps without the edited steps' own edges (all of them move
 * together). Every other group — other effects, other categories — stays a
 * target, also off the beat grid.
 */
export function dragSnapTargets(targets: readonly SnapTarget[], target: DragTarget, layout?: TimelineLayout): SnapTarget[] {
  if (dragLayer(target) === 'steps') {
    const own = layout?.layers.find(l => l.main && l.layer === 'steps')?.key ?? 'steps';
    return targets.filter(t => !(t.layer === 'steps' && (t.group === undefined || t.group === own)));
  }
  const id = (target as { id: string }).id;
  return targets.filter(t => !(t.layer === dragLayer(target) && t.id === id));
}

/** Shortest element in progress units: the 1/16-beat grid of the layer's section. */
function minProgress(layout: TimelineLayout, group: TimelineLayer): number | undefined {
  if (!(group.length > 0)) return undefined;
  return gridStep(group.unit, layout.bpm) / group.length;
}

/** Rounds an axis position to the nearest grid line (grid lines start at 0). */
function quantize(value: number, grid: number): number {
  return grid > 0 ? Math.round(value / grid) * grid : value;
}

/**
 * Snaps an axis position; returns the value and the guide (element targets
 * only). Element edges within the threshold are magnetic and win; otherwise
 * the value locks onto the grid (always, not only near a line), so a drag
 * moves in whole ticks like in a DAW. Snapping off = the raw value.
 */
function snapAxis(value: number, targets: readonly SnapTarget[], frame: DragFrame): { value: number; guide: number | null } {
  if (!frame.snap) return { value, guide: null };
  const elements = targets.filter(t => t.kind === 'element');
  const onElement = snap(value, elements, frame.threshold);
  if (onElement.target) return { value: onElement.value, guide: onElement.value };
  return { value: quantize(value, frame.grid), guide: null };
}

// ── Drag ─────────────────────────────────────────────────────────────────────

/**
 * Applies one pointer frame to the drag-start snapshot. `targets` are the
 * snap targets of the drag-start layout (see `dragSnapTargets`).
 */
export function computeDrag(start: DragStart, frame: DragFrame, targets: readonly SnapTarget[]): DragResult {
  const { target, layout, pass } = start;
  const delta = frame.axis - start.axis0;
  const group = dragGroup(layout, target);

  if (target.kind === 'move' || target.kind === 'edge') {
    const el = start.effect[target.layer].items.find(it => it.id === target.id);
    if (!el) return { guide: null };
    if (target.kind === 'edge') {
      const raw = progressToAxis(pass, el[target.edge]) + delta;
      const s = snapAxis(raw, targets, frame);
      const value = axisToProgress(pass, s.value);
      const minLength = minProgress(layout, group);
      return { edit: base => resizeElement(base, target.layer, target.id, target.edge, value, { minLength }), guide: s.guide };
    }
    // Move: an edge on an element edge wins (it is what the user aims at;
    // the closer one if both); otherwise the start edge locks onto the grid.
    const a0 = progressToAxis(pass, el.start) + delta;
    const a1 = progressToAxis(pass, el.end) + delta;
    const sa = snapAxis(a0, targets, frame);
    const sb = snapAxis(a1, targets, frame);
    const elementA = sa.guide !== null;
    const elementB = sb.guide !== null;
    const useEnd = elementB && (!elementA || Math.abs(sb.value - a1) < Math.abs(sa.value - a0));
    const shift = useEnd ? sb.value - a1 : sa.value - a0;
    const guide = useEnd ? sb.guide : sa.guide;
    const to = axisToProgress(pass, a0 + shift);
    const row = frame.row;
    return { edit: base => moveElement(base, target.layer, target.id, to, { row }), guide };
  }

  // Steps: positions in the chaser unit from the section start.
  const steps = start.steps;
  if (!steps) return { guide: null };
  const lengths = chaserStepLengths(steps);
  const { starts, total } = stepStarts(lengths);
  if (!(total > 0)) return { guide: null };
  if (target.kind === 'step-boundary') {
    const raw = progressToAxis(pass, starts[target.boundary]! / total) + delta;
    const s = snapAxis(raw, targets, frame);
    const position = axisToProgress(pass, s.value) * total;
    return { stepPatch: c => dragStepBoundary(c, target.boundary, position), guide: s.guide };
  }
  const end = starts[target.index]! + lengths[target.index]!;
  const raw = progressToAxis(pass, end / total) + delta;
  const s = snapAxis(raw, targets, frame);
  const length = axisToProgress(pass, s.value) * total - starts[target.index]!;
  return { stepPatch: c => resizeStep(c, target.index, length), guide: s.guide };
}

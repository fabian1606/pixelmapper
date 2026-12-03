/**
 * Pointer side of timeline drags (rules 7, 23–27, 30).
 *
 * `press` arms a drag on pointerdown; it only starts once the pointer moved
 * a few pixels, so a plain click stays a click (selection). Every move
 * recomputes the result from the drag-start snapshot (`timeline-drag.ts`)
 * and previews it live; release commits exactly one undo step; Esc restores
 * the drag-start state and ends the drag without a history entry. The snap
 * guide is exposed only while a drag runs.
 */
import { onBeforeUnmount, ref } from 'vue';
import type { ChannelChaserConfig } from '~/utils/engine/types';
import { snapTargets } from '~/utils/effects/timeline-layout';
import type { LayerPass, SnapTarget, TimelineLayer, TimelineLayout } from '~/utils/effects/timeline-layout';
import type { Effect } from '~/utils/effects/types';
import { computeDrag, dragGroup, dragSnapTargets } from './timeline-drag';
import type { DragResult, DragStart, DragTarget } from './timeline-drag';
import { DRAG_THRESHOLD_PX, SNAP_THRESHOLD_PX } from './timeline-geometry';
import type { TimelineEditPort } from './timeline-port';

/** Inputs of the drag composable. */
export interface TimelineDragOptions {
  port: () => TimelineEditPort;
  layout: () => TimelineLayout;
  /** Effect behind a timeline group (by `TimelineLayer.key`). */
  effect: (groupKey: string) => Effect;
  steps: () => ChannelChaserConfig | null;
  /** Pointer x (client px) → axis position. */
  axisAt: (clientX: number) => number;
  /** Axis units per pixel (snap threshold). */
  axisPerPx: () => number;
  /** Snapping switched on in the header (Alt inverts it per frame). */
  snap: () => boolean;
  /** Grid step in axis units: the ruler tick step of the current zoom. */
  gridStep: () => number;
  /** Display row under the pointer for moves, inside the group with `groupKey`. */
  rowAt: (clientY: number, groupKey: string) => number | undefined;
}

/** Undo label of a drag. */
function describe(target: DragTarget): string {
  switch (target.kind) {
    case 'move': return target.layer === 'motion' ? 'Move Segment' : 'Move Texture';
    case 'edge': return target.layer === 'motion' ? 'Resize Segment' : 'Resize Texture';
    case 'step-boundary': return 'Move Step Boundary';
    case 'step-end': return 'Resize Step';
  }
}

/** Drag state machine of the timeline. */
export function useTimelineDrag(options: TimelineDragOptions) {
  /** A drag is running (moved past the threshold). */
  const dragging = ref(false);
  /** Axis position of the snap guide while dragging (element edges only). */
  const guide = ref<number | null>(null);

  let start: DragStart | null = null;
  let targets: SnapTarget[] = [];
  let downX = 0;
  let downRow: number | undefined;
  let last: DragResult | null = null;
  /** Group of the dragged element (its effect and its rows). */
  let group: TimelineLayer | null = null;

  /** Removes the window listeners. */
  function detach() {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onCancelPointer);
    window.removeEventListener('keydown', onKey, true);
  }

  /** Ends the drag state (no history). */
  function reset() {
    detach();
    start = null;
    last = null;
    group = null;
    dragging.value = false;
    guide.value = null;
  }

  /** Arms a drag on an original block. */
  function press(event: PointerEvent, target: DragTarget, pass: LayerPass) {
    if (event.button !== 0) return;
    reset();
    const layout = options.layout();
    group = dragGroup(layout, target);
    start = {
      target,
      layout,
      pass,
      axis0: options.axisAt(event.clientX),
      effect: options.effect(group.key),
      steps: options.steps(),
    };
    // Element edges only: the grid follows the zoom (`gridStep`) per frame.
    targets = dragSnapTargets(snapTargets(layout, { grid: false }), target, layout);
    downX = event.clientX;
    downRow = target.kind === 'move' ? options.rowAt(event.clientY, group.key) : undefined;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancelPointer);
    window.addEventListener('keydown', onKey, true);
  }

  /** Applies one pointer frame. */
  function onMove(event: PointerEvent) {
    if (!start) return;
    if (!dragging.value) {
      // A press becomes a drag after a few px, or when a move changes rows.
      const moved = Math.abs(event.clientX - downX) >= DRAG_THRESHOLD_PX;
      const rowChanged = start.target.kind === 'move' && !!group && options.rowAt(event.clientY, group.key) !== downRow;
      if (!moved && !rowChanged) return;
    }
    dragging.value = true;
    const result = computeDrag(start, {
      axis: options.axisAt(event.clientX),
      snap: options.snap() !== event.altKey,
      threshold: SNAP_THRESHOLD_PX * options.axisPerPx(),
      grid: options.gridStep(),
      row: start.target.kind === 'move' && group ? options.rowAt(event.clientY, group.key) : undefined,
    }, targets);
    last = result;
    guide.value = result.guide;
    const port = options.port();
    // The dragged element's group names the effect (focus may lag behind the press).
    if (result.edit) port.effect.preview(result.edit, group?.effectId ?? null);
    else if (result.stepPatch) port.steps.preview(result.stepPatch);
  }

  /** Release: one undo step for the whole drag (rule 30). */
  function onUp() {
    if (!start) return;
    const target = start.target;
    const result = last;
    const wasDragging = dragging.value;
    reset();
    if (!wasDragging || !result) return;
    const port = options.port();
    if (result.edit) port.effect.commitPreview(describe(target));
    else if (result.stepPatch) port.steps.commit(describe(target), result.stepPatch);
  }

  /** Restores the drag-start state (Esc, pointercancel) — rule 7. */
  function cancel(): boolean {
    if (!start) return false;
    const wasDragging = dragging.value;
    const port = options.port();
    const layer = start.target.kind === 'move' || start.target.kind === 'edge' ? 'effect' : 'steps';
    reset();
    if (wasDragging) {
      if (layer === 'effect') port.effect.cancelPreview();
      else port.steps.cancel();
    }
    return true;
  }

  function onCancelPointer() {
    cancel();
  }

  /** Esc during a drag cancels it and never reaches other handlers. */
  function onKey(event: KeyboardEvent) {
    if (event.key !== 'Escape') return;
    if (cancel()) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }

  onBeforeUnmount(() => cancel());

  return { dragging, guide, press, cancel };
}

/**
 * Actions of the GRADIENT group (approved UX S-B, plan §4.6) for the edited
 * step: the gradient, its selected stop (shared with the canvas through
 * `selectedGradientStop`), and the edits.
 *
 * Undo: stop edits (add, move, color) only change the effect → one
 * `SetEffect` via `useActiveEffect` (drags preview and commit once; the
 * engine store re-bakes the step values). Turning the step solid again
 * ("Make solid", deleting down to one stop) also writes the step values, so
 * it runs through `useBakedEffectEdit` as ONE `CompositeCommand` of
 * `SetEffect` + the channel snapshot.
 */
import { computed, watch } from 'vue';
import type { Ref } from 'vue';
import { useEffectEditorStore } from '~/stores/effect-editor-store';
import { useActiveEffect } from '~/composables/effects/use-active-effect';
import { useBakedEffectEdit } from '~/composables/effects/use-baked-effect-edit';
import {
  addGradientStop,
  deleteGradientStop,
  getStepGradient,
  makeSolid,
  moveGradientStop,
  setGradientStopValues,
  setStepGradient,
} from '~/utils/effects/gradient';
import type { Effect, StopValues } from '~/utils/effects/types';

export function useStepGradient(stepIndex: Ref<number>) {
  const active = useActiveEffect();
  const editor = useEffectEditorStore();
  const baked = useBakedEffectEdit();

  /** Gradient of the edited step (undefined = solid step). */
  const gradient = computed(() => (active.stepsEffect.value ? getStepGradient(active.stepsEffect.value, stepIndex.value) : undefined));

  /** Selected stop, clamped to the stops (the first one when none is selected). */
  const stopIndex = computed(() => {
    const g = gradient.value;
    if (!g) return 0;
    return Math.min(Math.max(0, editor.selectedGradientStop ?? 0), g.stops.length - 1);
  });

  // The color input always edits a stop: select the first when none is.
  watch(gradient, (g) => {
    if (g && editor.selectedGradientStop === null) editor.setGradientStop(0);
  }, { immediate: true });

  /** Applies `edit` to the step's gradient inside an effect (no-op without one). */
  function onGradient(e: Effect, edit: (g: NonNullable<ReturnType<typeof getStepGradient>>) => Effect): Effect {
    const g = getStepGradient(e, stepIndex.value);
    return g ? edit(g) : e;
  }

  // ── Stops ──────────────────────────────────────────────────────────────

  /** Click on the bar: adds a stop there (blend of its neighbours) and selects it. */
  function addStop(pos: number) {
    let index: number | null = null;
    active.update(e => onGradient(e, (g) => {
      const res = addGradientStop(g, pos);
      index = res.index;
      return setStepGradient(e, res.gradient);
    }), 'Add Gradient Stop');
    if (index !== null) editor.setGradientStop(index);
  }

  /** Index the dragged stop has after sorting (follows it across neighbours). */
  let movedIndex: number | null = null;

  /** Stop drag frame (from the drag start): live, no history. */
  function previewMove(index: number, pos: number) {
    active.preview(e => onGradient(e, (g) => {
      const res = moveGradientStop(g, index, pos);
      movedIndex = res.index;
      return setStepGradient(e, res.gradient);
    }));
  }

  /** Stop drag end: one undo step; the selection follows the stop. */
  function commitMove() {
    active.commitPreview('Move Gradient Stop');
    if (movedIndex !== null) editor.setGradientStop(movedIndex);
    movedIndex = null;
  }

  /** Esc during a stop drag. */
  function cancelMove() {
    active.cancelPreview();
    movedIndex = null;
  }

  // ── Values of the selected stop ─────────────────────────────────────────

  let scrubbing = false;

  /** Color / fader edit of the selected stop: preview while scrubbing, else one undo step. */
  function setValues(patch: StopValues) {
    const index = stopIndex.value;
    const mutator = (e: Effect) => onGradient(e, g => setStepGradient(e, setGradientStopValues(g, index, patch)));
    if (scrubbing) active.preview(mutator);
    else active.update(mutator, 'Change Gradient Stop');
  }

  const scrub = {
    start() { scrubbing = true; },
    end() {
      if (!scrubbing) return;
      scrubbing = false;
      active.commitPreview('Change Gradient Stop');
    },
  };

  // ── Solid again ─────────────────────────────────────────────────────────

  /**
   * Removes the gradient and writes `solid` into the step, as one undo step
   * (SetEffect + channel snapshot).
   */
  function commitSolid(description: string, edit: (e: Effect) => { effect: Effect; solid: StopValues | null }) {
    const g = gradient.value;
    if (!g) return;
    const step = stepIndex.value;
    baked.commit((e) => {
      const res = edit(e);
      return { effect: res.effect, solid: res.solid ? { stepIndex: step, values: res.solid, fixtureIds: g.fixtureIds } : null };
    }, description);
    editor.setGradientStop(null);
  }

  /** Backspace on a stop: deletes it; one stop left = solid again (auto). */
  function deleteStop(index: number) {
    const g = gradient.value;
    if (!g || !g.stops[index]) return;
    if (g.stops.length <= 2) {
      commitSolid('Make Solid', e => deleteGradientStop(e, stepIndex.value, index));
      return;
    }
    active.update(e => deleteGradientStop(e, stepIndex.value, index).effect, 'Delete Gradient Stop');
    editor.setGradientStop(Math.min(index, g.stops.length - 2));
  }

  /** "Make solid": keeps the selected stop's values. */
  function makeStepSolid() {
    const index = stopIndex.value;
    commitSolid('Make Solid', e => makeSolid(e, stepIndex.value, index));
  }

  return {
    gradient,
    stopIndex,
    selectStop: (i: number) => editor.setGradientStop(i),
    addStop,
    previewMove,
    commitMove,
    cancelMove,
    setValues,
    scrub,
    deleteStop,
    makeStepSolid,
  };
}

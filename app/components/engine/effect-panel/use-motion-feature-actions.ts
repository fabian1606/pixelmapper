/**
 * Edits of the motion features in the Motion tab (Pass, Fill / Clear edge,
 * rotate Arms / Twist, expand Origin / Count / Sequence, easing curve).
 * Every choice is one undo step on the selected segment; faders preview
 * while dragged and commit one step on release (`scrub`, rule 10).
 */
import { computed } from 'vue';
import type { ComputedRef } from 'vue';
import { updateSegment } from '~/utils/effects/effect-edits';
import { MAX_ARMS, MAX_RANDOM_ORIGINS, MAX_TWIST, setOriginMode, usesCurve } from '~/utils/effects/motion-features';
import type { Envelope, MotionPass, MotionSegment, OriginMode, OriginSequence } from '~/utils/effects/types';
import type { useEffectPanelActions } from './use-effect-panel-actions';

/** The panel actions this composable shares with its caller (one scrub state). */
type PanelActions = Pick<ReturnType<typeof useEffectPanelActions>, 'active' | 'scrub'>;

/** Numeric fields of the kind faders. */
export type ShapeFader = 'arms' | 'twist' | 'originCount';

/** Undo label and value rule of each kind fader. */
const SHAPE_FADERS: Record<ShapeFader, { label: string; value: (v: number) => Partial<MotionSegment> }> = {
  arms: { label: 'Change Arms', value: v => ({ arms: Math.min(MAX_ARMS, Math.max(1, Math.round(v))) }) },
  twist: { label: 'Change Twist', value: v => ({ twist: Math.min(MAX_TWIST, Math.max(-MAX_TWIST, v)) }) },
  originCount: { label: 'Change Origin Count', value: v => ({ originCount: Math.min(MAX_RANDOM_ORIGINS, Math.max(1, Math.round(v))) }) },
};

/**
 * Feature actions on the selected segment. `patch` applies a partial
 * segment as one undo step (MotionTab's `patch`); `actions` are the
 * caller's panel actions, so fader start / end and values share one scrub.
 */
export function useMotionFeatureActions(
  selected: ComputedRef<string | null>,
  segment: ComputedRef<MotionSegment | null>,
  patch: (p: Partial<Omit<MotionSegment, 'id'>>, description: string) => void,
  actions: PanelActions,
) {
  const { active, scrub } = actions;

  /** Pass (Through · Fill · Clear): one undo step. */
  function setPass(pass: MotionPass) {
    patch({ pass }, 'Change Pass');
  }

  /** Edge fader of Fill / Clear: previews while dragged. */
  function setEdge(envelope: Envelope) {
    const id = selected.value;
    if (id) scrub.value(e => updateSegment(e, id, { envelope }), 'Change Edge');
  }

  /** Undo label of a kind fader. */
  function shapeFaderLabel(field: ShapeFader): string {
    return SHAPE_FADERS[field].label;
  }

  /** A kind fader moved: previews while dragged, else one undo step. */
  function setShapeFader(field: ShapeFader, value: number) {
    const id = selected.value;
    const f = SHAPE_FADERS[field];
    if (id && f) scrub.value(e => updateSegment(e, id, f.value(value)), f.label);
  }

  /** Origin mode; choosing Random again draws a new seed (reshuffle). */
  function setOrigin(mode: OriginMode) {
    const id = selected.value;
    if (!id) return;
    active.update((e) => {
      const seg = e.motion.items.find(s => s.id === id);
      if (!seg) return e;
      const next = setOriginMode(seg, mode);
      return updateSegment(e, id, { originMode: next.originMode, originSeed: next.originSeed });
    }, mode === 'random' ? 'Shuffle Origins' : 'Change Origin');
  }

  /** Sequence of several handle origins. */
  function setSequence(sequence: OriginSequence) {
    patch({ sequence }, 'Change Sequence');
  }

  /** Easing curve drag preview. */
  function previewEasing(p: Partial<MotionSegment>) {
    const id = selected.value;
    if (id) active.preview(e => updateSegment(e, id, p));
  }

  /** "More" opens by itself when the easing is not linear. */
  const easingChanged = computed(() => !!segment.value && (segment.value.easing !== 'linear' || usesCurve(segment.value)));

  return { setPass, setEdge, shapeFaderLabel, setShapeFader, setOrigin, setSequence, previewEasing, easingChanged };
}

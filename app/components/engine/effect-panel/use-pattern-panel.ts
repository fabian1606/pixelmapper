/**
 * Pattern edits of the Motion tab (approved UX U-A, F-A, SH-A, PT-A): each
 * dropdown choice is one undo step on the selected pattern segment.
 * Changing the unit ends a running Reassign session without committing it,
 * because its clicked ranks belong to the old unit.
 */
import { computed } from 'vue';
import type { Ref } from 'vue';
import { updateSegment } from '~/utils/effects/effect-edits';
import { patternOf, setPatternFold, setPatternOrder, setPatternShape, setPatternUnit } from '~/utils/effects/pattern';
import type { MotionSegment, PatternFold, PatternOrder, PatternShape } from '~/utils/effects/types';
import type { PatternStepOption } from './element-kinds';
import { useEffectPanelActions } from './use-effect-panel-actions';

/** Pattern state and edits of the selected motion segment. */
export function usePatternPanel(segment: Ref<MotionSegment | null>) {
  const { active, editor } = useEffectPanelActions();

  /** A Reassign session runs on the selected segment. */
  const reassigning = computed(() => !!segment.value && editor.reassign?.segmentId === segment.value.id);

  /** Order source of the selected pattern. */
  const order = computed<PatternOrder>(() => (segment.value ? patternOf(segment.value).order : 'drawn'));

  /** True when the selected pattern numbers space cells (no order source). */
  const isSpace = computed(() => !!segment.value && patternOf(segment.value).unit === 'space');

  /** Applies `edit` to the selected segment's pattern as one undo step. */
  function edit(change: (seg: MotionSegment) => MotionSegment, description: string) {
    const id = segment.value?.id;
    if (!id) return;
    active.update((e) => {
      const seg = e.motion.items.find(s => s.id === id);
      return seg ? updateSegment(e, id, { pattern: change(seg).pattern }) : e;
    }, description);
  }

  /** "Step by": unit and repeat. */
  function setStep(option: PatternStepOption) {
    if (reassigning.value) editor.cancelReassign();
    edit(seg => setPatternUnit(seg, option.unit, option.repeat), 'Change Pattern Unit');
  }

  /** Fold dropdown. */
  function setFold(fold: PatternFold) {
    edit(seg => setPatternFold(seg, fold), 'Change Pattern');
  }

  /** Shape dropdown (space unit). */
  function setShape(shape: PatternShape) {
    edit(seg => setPatternShape(seg, shape), 'Change Pattern Shape');
  }

  /**
   * Order source. Choosing Random again draws a new seed (reshuffle);
   * choosing the current other source again changes nothing.
   */
  function setOrder(next: PatternOrder) {
    if (next === order.value && next !== 'random') return;
    edit(seg => setPatternOrder(seg, next), 'Change Pattern Order');
  }

  return { reassigning, order, isSpace, setStep, setFold, setShape, setOrder };
}

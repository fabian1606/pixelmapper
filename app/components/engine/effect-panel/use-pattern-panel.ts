/**
 * Pattern edits of the Motion tab (approved UX U-A, F-A, SH-A, PT-A): each
 * dropdown choice is one undo step on the selected pattern segment; the
 * "Lit at once" fader of the Random fold previews while dragged.
 * Changing the unit ends a running Reassign session without committing it,
 * because its clicked ranks belong to the old unit.
 */
import { computed } from 'vue';
import type { Ref } from 'vue';
import { updateSegment } from '~/utils/effects/effect-edits';
import {
  patternOf, patternUnitCount, setPatternFold, setPatternLit, setPatternOrder, setPatternSectors, setPatternShape, setPatternUnit,
} from '~/utils/effects/pattern';
import { patternFixtures } from '~/utils/effects/pattern-fixtures';
import { usePatternGroups } from '~/components/engine/canvas-tools/use-pattern-groups';
import { boundFace } from '~/utils/views/bound-views';
import type { MotionSegment, PatternFold, PatternOrder, PatternShape } from '~/utils/effects/types';
import type { PatternStepOption } from './element-kinds';
import { useEffectPanelActions } from './use-effect-panel-actions';

/** Pattern state and edits of the selected motion segment. */
export function usePatternPanel(segment: Ref<MotionSegment | null>) {
  const { active, editor, scrub } = useEffectPanelActions();
  const groups = usePatternGroups();

  /** Units of the largest container: the upper end of "Lit at once" (heads in the segment's own view face). */
  const unitCount = computed(() => {
    const seg = segment.value;
    const effect = active.effect.value;
    return seg && effect ? patternUnitCount(effect, seg, patternFixtures(active.fixtures.value, boundFace(seg)), groups.value) : 0;
  });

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

  /** Fold dropdown; choosing Random again reshuffles (new seed). */
  function setFold(fold: PatternFold) {
    if (reassigning.value && fold === 'random') editor.cancelReassign();
    edit(seg => setPatternFold(seg, fold), 'Change Pattern');
  }

  /** A pattern fader: previews while dragged, one undo step on release. */
  function fader(change: (seg: MotionSegment, value: number) => MotionSegment, description: string) {
    return {
      start: () => scrub.start(),
      set(value: number) {
        const id = segment.value?.id;
        if (!id) return;
        scrub.value((e) => {
          const seg = e.motion.items.find(s => s.id === id);
          return seg ? updateSegment(e, id, { pattern: change(seg, value).pattern }) : e;
        }, description);
      },
      end: () => scrub.end(description),
    };
  }

  /** "Lit at once" of the Random fold. */
  const lit = fader(setPatternLit, 'Change Lit at Once');
  /** "Sectors" of the Sectors shape. */
  const sectors = fader(setPatternSectors, 'Change Sectors');

  /** Shape dropdown (space unit). */
  function setShape(shape: PatternShape) {
    edit(seg => setPatternShape(seg, shape), 'Change Pattern Shape');
  }

  /** Order source (Drawn, Patch order); choosing the current one again changes nothing. */
  function setOrder(next: PatternOrder) {
    if (next === order.value) return;
    edit(seg => setPatternOrder(seg, next), 'Change Pattern Order');
  }

  return { reassigning, order, isSpace, unitCount, lit, sectors, setStep, setFold, setShape, setOrder };
}

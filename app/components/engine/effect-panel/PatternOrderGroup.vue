<script setup lang="ts">
/**
 * ORDER group of a pattern segment (approved UX U-A + F-A, plan §4.7):
 * "Step by" (the unit with its repeat: Groups, Fixtures, Fixtures · each
 * group, Heads, Heads · each fixture, Space), then one row that adapts to
 * it — Reassign (a canvas session: click units in order; reads "Done"
 * while it runs) or, for Space, the cell shape — next to the fold (One by
 * one, Every 2nd / 3rd / 4th, Pairs, Halves). The order source sits under
 * "More" in MotionTab.
 */
import { computed } from 'vue';
import { Check, ListOrdered } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { DEFAULT_SHAPE } from '~/utils/effects/pattern-shapes';
import { patternOf } from '~/utils/effects/pattern';
import type { MotionSegment, PatternFold, PatternShape } from '~/utils/effects/types';
import { PATTERN_FOLDS, PATTERN_SHAPE_OPTIONS, PATTERN_STEPS, patternStepValue } from './element-kinds';
import type { PatternStepOption } from './element-kinds';
import PanelGroup from './PanelGroup.vue';
import PanelSelectRow from './PanelSelectRow.vue';

const props = defineProps<{
  segment: MotionSegment;
  /** A Reassign session runs on this segment. */
  reassigning: boolean;
}>();

const emit = defineEmits<{
  'start-reassign': [];
  'finish-reassign': [];
  'set-step': [PatternStepOption];
  'set-fold': [PatternFold];
  'set-shape': [PatternShape];
  'dropdown-open-change': [boolean];
}>();

const pattern = computed(() => patternOf(props.segment));
const step = computed(() => patternStepValue(pattern.value.unit, pattern.value.repeat));
const isSpace = computed(() => pattern.value.unit === 'space');

const stepOptions = PATTERN_STEPS.map(o => ({ value: o.value, label: o.label, icon: o.icon }));
const foldOptions = PATTERN_FOLDS.map(o => ({ value: String(o.value), label: o.label, icon: o.icon }));
const shapeOptions = PATTERN_SHAPE_OPTIONS.map(o => ({ value: o.value, label: o.label, icon: o.icon }));

/** "Step by" value → its unit and repeat. */
function onStep(value: string) {
  const option = PATTERN_STEPS.find(o => o.value === value);
  if (option) emit('set-step', option);
}

/** Fold value (numbers arrive as strings) → `PatternFold`. */
function onFold(value: string) {
  const fold = PATTERN_FOLDS.find(o => String(o.value) === value)?.value;
  if (fold !== undefined) emit('set-fold', fold);
}

/** Reassign starts the session; "Done" ends it. */
function toggleReassign() {
  if (props.reassigning) emit('finish-reassign');
  else emit('start-reassign');
}
</script>

<template>
  <PanelGroup title="Order">
    <PanelSelectRow
      label="Step by"
      :model-value="step"
      :options="stepOptions"
      @update="onStep"
      @dropdown-open-change="v => emit('dropdown-open-change', v)"
    />
    <div class="grid grid-cols-2 gap-2">
      <PanelSelectRow
        v-if="isSpace"
        hide-label
        label="Shape"
        :model-value="pattern.shape ?? DEFAULT_SHAPE"
        :options="shapeOptions"
        @update="v => emit('set-shape', v as PatternShape)"
        @dropdown-open-change="v => emit('dropdown-open-change', v)"
      />
      <Button
        v-else
        :variant="reassigning ? 'default' : 'outline'"
        size="sm"
        class="h-8 text-xs gap-1.5"
        data-reassign
        :aria-pressed="reassigning"
        @click="toggleReassign"
      >
        <component :is="reassigning ? Check : ListOrdered" class="h-3.5 w-3.5" />
        {{ reassigning ? 'Done' : 'Reassign' }}
      </Button>
      <PanelSelectRow
        hide-label
        label="Fold"
        :model-value="String(pattern.fold)"
        :options="foldOptions"
        @update="onFold"
        @dropdown-open-change="v => emit('dropdown-open-change', v)"
      />
    </div>
  </PanelGroup>
</template>

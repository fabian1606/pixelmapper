<script setup lang="ts">
/**
 * Easing of a motion segment (Motion tab, under "More"): a preset row
 * (Linear, Ease in, Ease out, Ease in-out, Hold, Ping-pong, Steps; Custom
 * once drawn) above a drawable curve — x = time within the segment, y =
 * where the front is. Built from `StrengthCurveEditor` (same look and
 * interaction: drag points, double-click adds one, Backspace removes the
 * selected one). Editing an enum easing turns it into a drawn curve.
 *
 * Emits segment patches: `preview` per drag move, `commit` on release,
 * `cancel` on Escape, `update` for discrete changes (preset, add / delete
 * point; each one undo step).
 */
import { computed } from 'vue';
import type { CurvePoint, MotionSegment } from '~/utils/effects/types';
import { applyEasingPreset, easingOptions, easingPresetId, editorPoints } from './easing-presets';
import PanelSelectRow from './PanelSelectRow.vue';
import StrengthCurveEditor from './StrengthCurveEditor.vue';

const props = defineProps<{
  segment: MotionSegment;
}>();

const emit = defineEmits<{
  preview: [Partial<MotionSegment>];
  commit: [Partial<MotionSegment>];
  cancel: [];
  update: [Partial<MotionSegment>, string];
  'dropdown-open-change': [boolean];
}>();

/** Current preset id (enum, curve preset or Custom). */
const presetId = computed(() => easingPresetId(props.segment));
/** Select options (Custom only while active). */
const options = computed(() => easingOptions(presetId.value));
/** Points the editor shows. */
const points = computed(() => editorPoints(props.segment));

/** A drawn curve as a segment patch (the enum stays linear underneath). */
function asCurve(curve: CurvePoint[]): Partial<MotionSegment> {
  return { curve, easing: 'linear' };
}

/** Preset change: one undo step. */
function onPreset(id: string) {
  const patch = applyEasingPreset(id);
  if (patch) emit('update', patch, 'Change Easing');
}
</script>

<template>
  <div class="flex flex-col gap-1.5" data-easing-curve>
    <PanelSelectRow
      label="Easing"
      :model-value="presetId"
      :options="options"
      @update="onPreset"
      @dropdown-open-change="v => emit('dropdown-open-change', v)"
    />
    <StrengthCurveEditor
      :model-value="points"
      @preview="c => emit('preview', asCurve(c))"
      @commit="c => emit('commit', asCurve(c))"
      @cancel="emit('cancel')"
      @update="c => emit('update', asCurve(c), 'Change Easing Curve')"
    />
  </div>
</template>

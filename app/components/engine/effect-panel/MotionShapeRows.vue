<script setup lang="ts">
/**
 * Kind-specific rows of the SEGMENT group (discrete choices and numbers;
 * everything spatial is edited on the canvas):
 * - Rotate with pass Through: Arms (1–8 evenly spaced beams) and Twist
 *   (turns per world unit of distance from the center: propeller → spiral).
 * - Expand: Origin (Handles · Random; choosing Random again draws a new
 *   seed), Count (Random: 1–5 origins at once, re-drawn per pass) and
 *   Sequence (Handles with more than one origin: Together · One after another).
 * Faders emit start / value / end (preview while dragged, one undo step on
 * release); selects emit one change each.
 */
import { computed } from 'vue';
import Replaceable from '~/components/extension-host/Replaceable.vue';
import {
  armsOf, expandOrigins, MAX_ARMS, MAX_RANDOM_ORIGINS, MAX_TWIST, originCountOf, originModeOf, passOf, sequenceOf, twistOf,
} from '~/utils/effects/motion-features';
import type { MotionSegment, OriginMode, OriginSequence } from '~/utils/effects/types';
import PanelSelectRow from './PanelSelectRow.vue';
import { PANEL_FADER_FILL } from './element-kinds';

const props = defineProps<{
  segment: MotionSegment;
}>();

/** Numeric fields the faders edit. */
type ShapeFader = 'arms' | 'twist' | 'originCount';

const emit = defineEmits<{
  'fader-start': [];
  fader: [ShapeFader, number];
  'fader-end': [ShapeFader];
  'set-origin-mode': [OriginMode];
  'set-sequence': [OriginSequence];
  'dropdown-open-change': [boolean];
}>();

/** Origin select options. */
const ORIGIN_OPTIONS: { value: OriginMode; label: string; description: string }[] = [
  { value: 'handles', label: 'Handles', description: 'Origins placed on the canvas (Alt-click adds one)' },
  { value: 'random', label: 'Random', description: 'New random origins every pass (choose again for a new layout)' },
];
/** Sequence select options. */
const SEQUENCE_OPTIONS: { value: OriginSequence; label: string }[] = [
  { value: 'together', label: 'Together' },
  { value: 'chain', label: 'One after another' },
];

const isRotate = computed(() => props.segment.kind === 'rotate' && passOf(props.segment) === 'through');
const isExpand = computed(() => props.segment.kind === 'expand');
const mode = computed(() => originModeOf(props.segment));
/** Sequence only matters with more than one handle origin. */
const showSequence = computed(() => isExpand.value && mode.value === 'handles' && expandOrigins(props.segment).length > 1);
</script>

<template>
  <template v-if="isRotate">
    <Replaceable
      name="pm.fader"
      data-arms
      :color="PANEL_FADER_FILL"
      label="Arms"
      :min="1"
      :max="MAX_ARMS"
      :step="1"
      :model-value="armsOf(segment)"
      @scrub-start="emit('fader-start')"
      @update:model-value="(v: number) => emit('fader', 'arms', v)"
      @scrub-end="emit('fader-end', 'arms')"
    />
    <Replaceable
      name="pm.fader"
      data-twist
      :color="PANEL_FADER_FILL"
      label="Twist"
      :min="-MAX_TWIST"
      :max="MAX_TWIST"
      :step="0.05"
      :value-text="twistOf(segment).toFixed(2)"
      :model-value="twistOf(segment)"
      @scrub-start="emit('fader-start')"
      @update:model-value="(v: number) => emit('fader', 'twist', v)"
      @scrub-end="emit('fader-end', 'twist')"
    />
  </template>
  <template v-if="isExpand">
    <PanelSelectRow
      label="Origin"
      :model-value="mode"
      :options="ORIGIN_OPTIONS"
      @update="v => emit('set-origin-mode', v as OriginMode)"
      @dropdown-open-change="v => emit('dropdown-open-change', v)"
    />
    <Replaceable
      v-if="mode === 'random'"
      name="pm.fader"
      data-origin-count
      :color="PANEL_FADER_FILL"
      label="Count"
      :min="1"
      :max="MAX_RANDOM_ORIGINS"
      :step="1"
      :model-value="originCountOf(segment)"
      @scrub-start="emit('fader-start')"
      @update:model-value="(v: number) => emit('fader', 'originCount', v)"
      @scrub-end="emit('fader-end', 'originCount')"
    />
    <PanelSelectRow
      v-if="showSequence"
      label="Sequence"
      :model-value="sequenceOf(segment)"
      :options="SEQUENCE_OPTIONS"
      @update="v => emit('set-sequence', v as OriginSequence)"
      @dropdown-open-change="v => emit('dropdown-open-change', v)"
    />
  </template>
</template>

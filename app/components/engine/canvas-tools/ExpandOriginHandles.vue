<script setup lang="ts">
/**
 * Further origins of an Expand glyph (`expand-origins.ts`): a dashed ring
 * of the shared radius around each, a small center dot while the segment
 * is not selected, and a round handle on each while it is (filled blue
 * when that origin is selected, like a selected gradient stop). Rendered
 * inside the glyph group of `EffectCanvasOverlay.vue`, so the group's
 * opacity and hit rules apply.
 */
import type { OriginHandleView } from './expand-origins';

defineProps<{
  /** Further origins in viewport px (origin index ≥ 1). */
  origins: OriginHandleView[];
  /** Shared ring radius in px. */
  r: number;
  /** Whether the segment is selected (handles instead of dots). */
  selected: boolean;
  /** Selected origin index of this segment, or null. */
  selectedIndex: number | null;
}>();

const emit = defineEmits<{ 'origin-down': [MouseEvent, number] }>();

/** Glyph stroke (blue), ring stroke (light blue) and handle fill of the approved mockups. */
const FX = '#6f9fd8';
const FX_LIGHT = '#9cc3f2';
const HANDLE_FILL = '#fafafa';
</script>

<template>
  <g v-for="o in origins" :key="o.index" :data-expand-origin="o.index">
    <!-- Ring of the shared radius: wide transparent hit stroke + dashed ring -->
    <circle :cx="o.x" :cy="o.y" :r="r" fill="none" stroke="transparent" stroke-width="14" />
    <circle :cx="o.x" :cy="o.y" :r="r" fill="none" :stroke="selected ? FX_LIGHT : FX" stroke-width="2" stroke-dasharray="6 5" />
    <circle v-if="!selected" :cx="o.x" :cy="o.y" r="4" :fill="FX" />
    <!-- Round move handle (Alt-click removes the origin) -->
    <circle
      v-else
      :cx="o.x" :cy="o.y" r="6.5"
      :fill="selectedIndex === o.index ? FX : HANDLE_FILL" :stroke="FX" stroke-width="2.5"
      class="handle" data-handle="expandOrigin" :data-origin-index="o.index" style="cursor: grab"
      :data-selected-origin="selectedIndex === o.index || undefined"
      @mousedown="emit('origin-down', $event, o.index)"
    />
  </g>
</template>

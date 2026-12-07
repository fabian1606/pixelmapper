<script setup lang="ts">
/**
 * Arrow of the selected texture (texture package 2026-12): noise = drift
 * direction, length = patch size; wave = line direction, length =
 * wavelength. A line with the arrow head as the tip handle (direction +
 * length) and a round tail handle (moves the whole arrow), styled like the
 * selected travel arrow (round = move). Presentational `<g>`; the overlay
 * runs the drags. Only the handles take presses.
 */
import type { TextureArrowView } from './texture-gizmos';

defineProps<{
  view: TextureArrowView;
}>();

const emit = defineEmits<{
  /** Press on a handle: `move` = tail, `tip` = head. */
  (e: 'handle-down', event: MouseEvent, role: 'move' | 'tip'): void;
}>();

/** Glyph colors of the approved mockups. */
const FX = '#6f9fd8';
const FX_LIGHT = '#9cc3f2';
const HANDLE_FILL = '#fafafa';
</script>

<template>
  <g data-texture-arrow>
    <line
      :x1="view.start.x" :y1="view.start.y" :x2="view.lineEnd.x" :y2="view.lineEnd.y"
      :stroke="FX_LIGHT" stroke-width="2" pointer-events="none"
    />
    <!-- Tail: round handle, moves the whole arrow -->
    <circle
      :cx="view.start.x" :cy="view.start.y" r="6.5" :fill="HANDLE_FILL" :stroke="FX" stroke-width="2.5"
      class="handle" data-texture-handle="arrowMove"
      @mousedown="emit('handle-down', $event, 'move')"
    >
      <title>{{ view.title }}</title>
    </circle>
    <!-- Head: tip handle, sets direction and length -->
    <polygon
      :points="view.head" :fill="HANDLE_FILL" :stroke="FX" stroke-width="2" stroke-linejoin="round"
      class="handle" data-texture-handle="arrowTip"
      @mousedown="emit('handle-down', $event, 'tip')"
    >
      <title>{{ view.title }}</title>
    </polygon>
  </g>
</template>

<style scoped>
.handle {
  pointer-events: visiblePainted;
  cursor: grab;
}
</style>

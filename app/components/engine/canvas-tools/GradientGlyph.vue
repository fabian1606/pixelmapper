<script setup lang="ts">
/**
 * Step gradient on the canvas (approved mix of O-B and O-C, plan §4.6):
 * a thin semi-transparent ribbon along the line, the line ends as round
 * handles filled with their stop color (white border), middle stops as
 * smaller colored dots; the selected stop has a yellow ring.
 *
 * Presentational `<g>` inside the overlay's SVG; the overlay runs the drags
 * (end = move the line end, dot = move the stop along the line) and the
 * double-click on the line (adds a stop).
 */
import type { GradientOverlayView } from './gradient-overlay';
import { END_HANDLE_R, RIBBON_OPACITY, RIBBON_PX, SELECTED_RING, STOP_DOT_R } from './gradient-overlay';

defineProps<{
  view: GradientOverlayView;
  /** Selected stop index (shared with the panel), or null. */
  selectedStop: number | null;
  /** Unique id of the ribbon's SVG gradient. */
  paintId: string;
}>();

const emit = defineEmits<{
  (e: 'end-down', event: MouseEvent, end: 'from' | 'to', stopIndex: number | null): void;
  (e: 'stop-down', event: MouseEvent, index: number): void;
  (e: 'line-down', event: MouseEvent): void;
  (e: 'line-dblclick', event: MouseEvent): void;
}>();

/** White handle border. */
const BORDER = '#fafafa';
</script>

<template>
  <g data-gradient-overlay class="gradient-hit">
    <defs>
      <linearGradient :id="paintId" gradientUnits="userSpaceOnUse" :x1="view.from.x" :y1="view.from.y" :x2="view.to.x" :y2="view.to.y">
        <stop v-for="(s, i) in view.ribbon" :key="i" :offset="s.offset" :stop-color="s.color" />
      </linearGradient>
    </defs>
    <!-- Ribbon: wide transparent hit stroke (double-click adds a stop), thin colored band -->
    <line
      :x1="view.from.x" :y1="view.from.y" :x2="view.to.x" :y2="view.to.y"
      stroke="transparent" stroke-width="14"
      data-gradient-line
      @mousedown="emit('line-down', $event)"
      @dblclick="emit('line-dblclick', $event)"
    />
    <line
      :x1="view.from.x" :y1="view.from.y" :x2="view.to.x" :y2="view.to.y"
      :stroke="`url(#${paintId})`" :stroke-width="RIBBON_PX" stroke-linecap="round" :opacity="RIBBON_OPACITY"
      pointer-events="none"
    />

    <!-- Middle stops: smaller colored dots -->
    <g v-for="d in view.dots" :key="`dot-${d.index}`">
      <circle v-if="d.index === selectedStop" :cx="d.x" :cy="d.y" :r="STOP_DOT_R + 4" fill="none" :stroke="SELECTED_RING" stroke-width="2" pointer-events="none" />
      <circle
        :cx="d.x" :cy="d.y" :r="STOP_DOT_R" :fill="d.color" :stroke="BORDER" stroke-width="2"
        class="handle" :data-gradient-stop="d.index"
        @mousedown="emit('stop-down', $event, d.index)"
      />
    </g>

    <!-- Line ends: round handles in their stop color -->
    <g v-for="e in view.ends" :key="e.end">
      <circle v-if="e.stopIndex !== null && e.stopIndex === selectedStop" :cx="e.x" :cy="e.y" :r="END_HANDLE_R + 4" fill="none" :stroke="SELECTED_RING" stroke-width="2" pointer-events="none" />
      <circle
        :cx="e.x" :cy="e.y" :r="END_HANDLE_R" :fill="e.color" :stroke="BORDER" stroke-width="2.5"
        class="handle" :data-gradient-end="e.end"
        @mousedown="emit('end-down', $event, e.end, e.stopIndex)"
      />
    </g>
  </g>
</template>

<style scoped>
/* Clickable on its strokes and handles only, also while the overlay lets presses through. */
.gradient-hit {
  pointer-events: visiblePainted;
}

.gradient-hit .handle {
  cursor: grab;
}
</style>

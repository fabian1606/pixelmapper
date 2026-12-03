<script setup lang="ts">
/**
 * Texture area (approved UX AR-A, plan §4.6): rectangle with a soft-looking
 * edge, a round center handle (move) and a square corner handle (size).
 * Only the selected texture shows frame and handles at full strength; other
 * area textures are drawn at 35 % without handles and select their texture
 * on click. Presentational `<g>`; the overlay runs the drags.
 */
import type { AreaRole, AreaView } from './area-overlay';

defineProps<{
  view: AreaView;
  selected: boolean;
  textureId: string;
}>();

const emit = defineEmits<{
  /** Press on the frame / body (selects a faded area). */
  (e: 'body-down', event: MouseEvent): void;
  (e: 'handle-down', event: MouseEvent, role: AreaRole): void;
}>();

/** Glyph colors of the approved mockups. */
const FX = '#6f9fd8';
const FX_LIGHT = '#9cc3f2';
const HANDLE_FILL = '#fafafa';
/** Opacity of not-selected areas (G1). */
const FADED_OPACITY = 0.35;
</script>

<template>
  <g :data-texture-area="textureId" :data-selected="selected || undefined" :opacity="selected ? 1 : FADED_OPACITY" class="area-hit">
    <!-- Soft edge: a wide blurred band under the frame -->
    <rect
      :x="view.x" :y="view.y" :width="Math.max(0, view.w)" :height="Math.max(0, view.h)" rx="6"
      fill="none" :stroke="FX_LIGHT" stroke-width="12" stroke-opacity="0.18" filter="url(#effect-area-soft)"
      pointer-events="none"
    />
    <rect
      :x="view.x" :y="view.y" :width="Math.max(0, view.w)" :height="Math.max(0, view.h)" rx="6"
      :fill="FX" fill-opacity="0.06" :stroke="FX_LIGHT" stroke-width="2" stroke-dasharray="6 5"
      data-area-body
      @mousedown="emit('body-down', $event)"
    />
    <template v-if="selected">
      <circle
        :cx="view.center.x" :cy="view.center.y" r="6.5" :fill="HANDLE_FILL" :stroke="FX" stroke-width="2.5"
        class="handle" data-area-handle="center"
        @mousedown="emit('handle-down', $event, 'center')"
      />
      <rect
        :x="view.corner.x - 6" :y="view.corner.y - 6" width="12" height="12" rx="2" :fill="HANDLE_FILL" :stroke="FX" stroke-width="2.5"
        class="handle" data-area-handle="corner"
        @mousedown="emit('handle-down', $event, 'corner')"
      />
    </template>
  </g>
</template>

<style scoped>
.area-hit {
  pointer-events: visiblePainted;
  cursor: pointer;
}

.area-hit .handle {
  cursor: grab;
}
</style>

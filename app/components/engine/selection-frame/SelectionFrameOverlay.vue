<script setup lang="ts">
/**
 * Selection frame of the 2D editor (Figma-style): a thin box around every
 * selected fixture and eight handles. A handle drag spreads or squeezes the
 * fixtures' positions (`selection-frame-geometry.ts`); the drag itself runs
 * in `useSelection` (interaction `scale`), this component only draws and
 * reports which handle was pressed.
 */
import { computed } from 'vue';
import { FRAME_HANDLES, handleCursor, handlePoint, type FrameHandle, type SelectionFrame } from './selection-frame-geometry';

const props = defineProps<{
  /** Frame in canvas world pixels (null = nothing drawn). */
  frame: SelectionFrame | null;
  /** Canvas world px → viewport px. */
  worldToViewport: (x: number, y: number) => { x: number; y: number };
  /** Handles are offered (moving is allowed and no other gesture owns the pointer). */
  interactive: boolean;
}>();

const emit = defineEmits<{
  (e: 'handle-down', handle: FrameHandle, event: MouseEvent): void;
}>();

/** Frame colour: the selection yellow, a bit softer than the fixture outlines. */
const FRAME_COLOR = 'rgba(251, 191, 36, 0.85)';
/** Side length of a handle square (viewport px). */
const HANDLE_SIZE = 7;
/** Below this frame size (viewport px) the edge handles are hidden (corners suffice). */
const EDGE_HANDLE_MIN_PX = 3 * HANDLE_SIZE;

/** The frame box and its handles in viewport px. */
const view = computed(() => {
  const f = props.frame;
  if (!f) return null;
  const a = props.worldToViewport(f.outer.minX, f.outer.minY);
  const b = props.worldToViewport(f.outer.maxX, f.outer.maxY);
  const box = { minX: Math.min(a.x, b.x), minY: Math.min(a.y, b.y), maxX: Math.max(a.x, b.x), maxY: Math.max(a.y, b.y) };
  const w = box.maxX - box.minX;
  const h = box.maxY - box.minY;
  const handles = props.interactive
    ? FRAME_HANDLES
      .filter(hd => hd.length === 2 || ((hd === 'n' || hd === 's') ? w >= EDGE_HANDLE_MIN_PX : h >= EDGE_HANDLE_MIN_PX))
      .map(hd => ({ id: hd, ...handlePoint(box, hd), cursor: handleCursor(hd) }))
    : [];
  return { x: box.minX, y: box.minY, w, h, handles };
});

/** A handle press starts the frame drag; the viewport must not start a selection gesture. */
function onHandleDown(handle: FrameHandle, e: MouseEvent) {
  if (e.button !== 0) return;
  e.stopPropagation();
  e.preventDefault();
  emit('handle-down', handle, e);
}
</script>

<template>
  <svg v-if="view" class="absolute inset-0 w-full h-full pointer-events-none overflow-visible">
    <rect
      :x="view.x - 0.5" :y="view.y - 0.5"
      :width="view.w + 1" :height="view.h + 1"
      fill="none"
      :stroke="FRAME_COLOR"
      stroke-width="1"
    />
    <rect
      v-for="hd in view.handles"
      :key="hd.id"
      :x="hd.x - HANDLE_SIZE / 2" :y="hd.y - HANDLE_SIZE / 2"
      :width="HANDLE_SIZE" :height="HANDLE_SIZE"
      fill="white"
      :stroke="FRAME_COLOR"
      stroke-width="1"
      class="pointer-events-auto"
      :style="{ cursor: hd.cursor }"
      @mousedown="onHandleDown(hd.id, $event)"
    />
  </svg>
</template>

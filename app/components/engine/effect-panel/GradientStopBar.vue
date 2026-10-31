<script setup lang="ts">
/**
 * Stop bar of the GRADIENT group (approved UX S-B): the gradient as a bar,
 * its stops as colored dots below (the selected one with the yellow ring,
 * same stops and selection as the canvas). A click on the bar adds a stop,
 * dragging a dot moves it (live, one undo step on release, Esc restores),
 * Backspace/Delete deletes the selected stop (the key stops here, so the
 * panel never deletes the step).
 */
import { ref } from 'vue';
import { gradientCss, stopCss } from '~/utils/effects/gradient';
import type { StepGradient } from '~/utils/effects/types';
import { barPosition, stopLeft } from './gradient-panel';

const props = defineProps<{
  gradient: StepGradient;
  selected: number;
}>();

const emit = defineEmits<{
  select: [index: number];
  add: [pos: number];
  'move-preview': [index: number, pos: number];
  'move-commit': [];
  'move-cancel': [];
  delete: [index: number];
}>();

const root = ref<HTMLElement | null>(null);
/** Stop being dragged (index at drag start), or null. */
const dragging = ref<number | null>(null);
/** Whether the pointer moved since pointerdown (a click only selects). */
let moved = false;

/** Stop position under a client x. */
function posAt(clientX: number): number {
  return root.value ? barPosition(clientX, root.value.getBoundingClientRect()) : 0;
}

/** Click on the bar itself: a new stop there. */
function onBarClick(event: MouseEvent) {
  emit('add', posAt(event.clientX));
}

/** Pointer down on a stop: select it and start a possible drag. */
function onStopDown(event: PointerEvent, index: number) {
  if (event.button !== 0) return;
  event.preventDefault();
  emit('select', index);
  dragging.value = index;
  moved = false;
  (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
  root.value?.focus();
}

function onPointerMove(event: PointerEvent) {
  if (dragging.value === null) return;
  moved = true;
  emit('move-preview', dragging.value, posAt(event.clientX));
}

function onPointerUp() {
  if (dragging.value === null) return;
  dragging.value = null;
  if (moved) emit('move-commit');
}

/** Backspace/Delete deletes the selected stop; Esc cancels a drag. */
function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && dragging.value !== null) {
    dragging.value = null;
    emit('move-cancel');
  }
  else if (event.key === 'Backspace' || event.key === 'Delete') {
    emit('delete', props.selected);
  }
  else return;
  event.preventDefault();
  event.stopPropagation();
}
</script>

<template>
  <div
    ref="root"
    class="relative h-8 outline-none rounded focus-visible:ring-2 focus-visible:ring-ring/50"
    tabindex="0"
    aria-label="Gradient stops"
    data-gradient-bar
    @pointermove="onPointerMove"
    @pointerup="onPointerUp"
    @pointercancel="onPointerUp"
    @keydown="onKeydown"
  >
    <div
      class="h-4 rounded border border-border cursor-copy"
      :style="{ background: gradientCss(gradient) }"
      title="Click to add a stop"
      data-gradient-strip
      @click="onBarClick"
    />
    <button
      v-for="(stop, i) in gradient.stops"
      :key="i"
      type="button"
      tabindex="-1"
      class="absolute top-[19px] size-3 -translate-x-1/2 rounded-full border-2 border-foreground cursor-ew-resize"
      :class="i === selected && 'ring-2 ring-primary ring-offset-2 ring-offset-background'"
      :style="{ left: stopLeft(stop.pos), background: stopCss(stop.values) }"
      :aria-label="`Stop ${i + 1}`"
      :aria-pressed="i === selected"
      :data-stop="i"
      @pointerdown="onStopDown($event, i)"
    />
  </div>
</template>

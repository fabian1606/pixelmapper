<script setup lang="ts">
/**
 * Strength curve editor for a texture (wireframe panel 3B): an SVG line
 * through draggable points with start / length / end labels below.
 *
 * - Drag a point in 2D; the first and last points are pinned to pos 0 and 1
 *   and only move vertically; inner points can't pass their neighbours.
 * - Click selects a point; double-click on empty area adds one.
 * - Backspace/Delete removes the selected inner point (endpoints stay).
 * - Escape during a drag emits `cancel` (the parent restores).
 *
 * An empty `modelValue` means constant 1 and is shown as (0,1)–(1,1).
 * Emits fresh arrays only: `preview` per drag move, `commit` on pointer up,
 * `update` for add/delete (each one undo step).
 */
import { computed, ref, shallowRef } from 'vue';
import { useElementSize } from '@vueuse/core';
import type { CurvePoint } from '~/utils/effects/types';

const props = defineProps<{
  modelValue: CurvePoint[];
  startLabel?: string;
  endLabel?: string;
  lengthLabel?: string;
}>();

const emit = defineEmits<{
  preview: [CurvePoint[]];
  commit: [CurvePoint[]];
  cancel: [];
  update: [CurvePoint[]];
}>();

// ── Geometry ────────────────────────────────────────────────────────────────

/** SVG height in px. */
const HEIGHT = 60;
/** Fallback width before the element has been measured (e.g. in tests). */
const FALLBACK_WIDTH = 256;
/** Inset so handles at the edges are not clipped. */
const PAD = 6;
/** Y of value 1. */
const TOP = PAD;
/** Y of value 0 (baseline). */
const BASE = HEIGHT - PAD;
/** Minimum pos distance between neighbouring points. */
const MIN_SPACING = 0.01;

const container = ref<HTMLElement | null>(null);
const svgEl = ref<SVGSVGElement | null>(null);
const { width: measuredWidth } = useElementSize(container);

/** Current drawing width in px. */
const width = computed(() => (measuredWidth.value > 0 ? measuredWidth.value : FALLBACK_WIDTH));

/** Maps pos (0..1) to SVG x. */
function toX(pos: number): number {
  return PAD + pos * (width.value - PAD * 2);
}

/** Maps value (0..1) to SVG y. */
function toY(value: number): number {
  return BASE - value * (BASE - TOP);
}

/** Clamps to 0..1. */
function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}

/** Maps a pointer's client position to (pos, value), clamped to 0..1. */
function clientToPoint(clientX: number, clientY: number): CurvePoint {
  const rect = svgEl.value?.getBoundingClientRect();
  const w = rect && rect.width > 0 ? rect.width : width.value;
  const h = rect && rect.height > 0 ? rect.height : HEIGHT;
  const x = (clientX - (rect?.left ?? 0)) * (width.value / w);
  const y = (clientY - (rect?.top ?? 0)) * (HEIGHT / h);
  return {
    pos: clamp01((x - PAD) / (width.value - PAD * 2)),
    value: clamp01((BASE - y) / (BASE - TOP)),
  };
}

// ── Points ──────────────────────────────────────────────────────────────────

/** Sorted copies of the prop's points; empty → constant 1. */
function normalizedPoints(src: readonly CurvePoint[]): CurvePoint[] {
  if (src.length === 0) return [{ pos: 0, value: 1 }, { pos: 1, value: 1 }];
  const sorted = src.map(p => ({ pos: p.pos, value: p.value })).sort((a, b) => a.pos - b.pos);
  if (sorted.length === 1) return [{ pos: 0, value: sorted[0]!.value }, { pos: 1, value: sorted[0]!.value }];
  return sorted;
}

/** Drag in progress: point index, pointer, start points and last draft. */
interface DragState {
  index: number;
  pointerId: number;
  start: CurvePoint[];
  draft: CurvePoint[] | null;
}

const drag = shallowRef<DragState | null>(null);

/** Index of the selected point (highlighted, target of Delete). */
const selected = ref<number | null>(null);

/** Points currently drawn: the drag draft or the normalized prop. */
const points = computed(() => drag.value?.draft ?? normalizedPoints(props.modelValue));

/** Line through all points. */
const linePath = computed(() => `M${points.value.map(p => `${toX(p.pos)},${toY(p.value)}`).join(' L')}`);

/** Closed area under the line. */
const areaPath = computed(() => {
  const pts = points.value;
  return `${linePath.value} L${toX(pts[pts.length - 1]!.pos)},${BASE} L${toX(pts[0]!.pos)},${BASE} Z`;
});

/** Returns a fresh array with point `index` moved to `target`, respecting pins and order. */
function movePoint(src: CurvePoint[], index: number, target: CurvePoint): CurvePoint[] {
  const next = src.map(p => ({ ...p }));
  const last = next.length - 1;
  let pos: number;
  if (index === 0) pos = 0;
  else if (index === last) pos = 1;
  else {
    const lo = next[index - 1]!.pos + MIN_SPACING;
    const hi = next[index + 1]!.pos - MIN_SPACING;
    pos = lo <= hi ? Math.min(hi, Math.max(lo, target.pos)) : (next[index - 1]!.pos + next[index + 1]!.pos) / 2;
  }
  next[index] = { pos, value: target.value };
  return next;
}

// ── Pointer handling ────────────────────────────────────────────────────────

/** Selects point `index` and starts dragging it with pointer capture. */
function onHandleDown(index: number, event: PointerEvent) {
  if (event.button !== 0) return;
  event.preventDefault();
  event.stopPropagation();
  svgEl.value?.focus({ focusVisible: false } as FocusOptions); // pointer focus: no focus ring
  selected.value = index;
  try {
    svgEl.value?.setPointerCapture?.(event.pointerId);
  } catch (err) {
    console.warn('[StrengthCurveEditor] pointer capture failed', err);
  }
  drag.value = { index, pointerId: event.pointerId, start: normalizedPoints(props.modelValue), draft: null };
}

/** Focuses the editor and clears the selection on empty-area clicks. */
function onBackgroundDown(event: PointerEvent) {
  if (event.button !== 0) return;
  svgEl.value?.focus({ focusVisible: false } as FocusOptions); // pointer focus: no focus ring
  selected.value = null;
}

/** Moves the dragged point and emits a preview. */
function onPointerMove(event: PointerEvent) {
  const state = drag.value;
  if (!state) return;
  const draft = movePoint(state.start, state.index, clientToPoint(event.clientX, event.clientY));
  drag.value = { ...state, draft };
  emit('preview', draft.map(p => ({ ...p })));
}

/** Ends the drag; commits when the point actually moved. */
function onPointerUp(event: PointerEvent) {
  const state = drag.value;
  if (!state) return;
  releaseCapture(event.pointerId);
  drag.value = null;
  if (state.draft) emit('commit', state.draft.map(p => ({ ...p })));
}

/** Releases pointer capture, ignoring environments without support. */
function releaseCapture(pointerId: number) {
  try {
    if (svgEl.value?.hasPointerCapture?.(pointerId)) svgEl.value.releasePointerCapture(pointerId);
  } catch (err) {
    console.warn('[StrengthCurveEditor] pointer release failed', err);
  }
}

/** Double-click on empty area inserts a point there and selects it. */
function onDoubleClick(event: MouseEvent) {
  if ((event.target as Element | null)?.closest?.('[data-handle]')) return;
  const p = clientToPoint(event.clientX, event.clientY);
  if (p.pos <= 0 || p.pos >= 1) return;
  const base = normalizedPoints(props.modelValue);
  // Refuse inserts too close to an existing point.
  if (base.some(q => Math.abs(q.pos - p.pos) < MIN_SPACING)) return;
  const next = [...base, p].sort((a, b) => a.pos - b.pos);
  selected.value = next.indexOf(p);
  emit('update', next.map(q => ({ ...q })));
}

/**
 * Keys while focused: Escape cancels a drag; Backspace/Delete removes the
 * selected inner point and never propagates (panel delete must not fire).
 */
function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && drag.value) {
    event.preventDefault();
    event.stopPropagation();
    releaseCapture(drag.value.pointerId);
    drag.value = null;
    emit('cancel');
    return;
  }
  if (event.key !== 'Backspace' && event.key !== 'Delete') return;
  event.preventDefault();
  event.stopPropagation();
  const base = normalizedPoints(props.modelValue);
  const index = selected.value;
  if (index === null || index <= 0 || index >= base.length - 1) return;
  selected.value = null;
  emit('update', base.filter((_, i) => i !== index));
}
</script>

<template>
  <div class="flex flex-col gap-0.5 w-full">
    <div ref="container" class="w-full">
      <svg
        ref="svgEl"
        :width="width"
        :height="HEIGHT"
        :viewBox="`0 0 ${width} ${HEIGHT}`"
        tabindex="0"
        class="block outline-none rounded-sm focus-visible:ring-ring/50 focus-visible:ring-[3px] select-none touch-none"
        data-testid="strength-svg"
        @pointerdown="onBackgroundDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointercancel="onPointerUp"
        @dblclick="onDoubleClick"
        @keydown="onKeydown"
      >
        <!-- Baseline -->
        <line :x1="0" :x2="width" :y1="BASE" :y2="BASE" class="stroke-border" />
        <!-- Area + line in the effect accent color -->
        <path :d="areaPath" fill="var(--modifier, #6f9fd8)" fill-opacity="0.18" />
        <path :d="linePath" fill="none" stroke="var(--modifier, #6f9fd8)" stroke-width="2" stroke-linejoin="round" />
        <!-- Handles; the selected one is filled with the accent color -->
        <circle
          v-for="(p, i) in points"
          :key="i"
          :data-handle="i"
          :data-selected="selected === i ? 'true' : undefined"
          :cx="toX(p.pos)"
          :cy="toY(p.value)"
          :r="selected === i ? 5.5 : 4.5"
          :fill="selected === i ? 'var(--modifier, #6f9fd8)' : 'white'"
          stroke="var(--modifier, #6f9fd8)"
          stroke-width="2"
          :class="i === 0 || i === points.length - 1 ? 'cursor-ns-resize' : 'cursor-move'"
          @pointerdown="onHandleDown(i, $event)"
        />
      </svg>
    </div>
    <!-- Start / length / end labels -->
    <div v-if="startLabel || lengthLabel || endLabel" class="grid grid-cols-3 text-[10px] leading-tight">
      <span class="font-mono text-muted-foreground text-left" data-label="start">{{ startLabel }}</span>
      <span class="text-muted-foreground/60 text-center" data-label="length">{{ lengthLabel }}</span>
      <span class="font-mono text-muted-foreground text-right" data-label="end">{{ endLabel }}</span>
    </div>
  </div>
</template>

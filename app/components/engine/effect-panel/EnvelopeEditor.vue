<script setup lang="ts">
/**
 * Envelope editor (wireframe variant 2B): preset select + repeat input,
 * an SVG curve with four horizontally draggable handles, and part labels.
 *
 * Handles: attack end (top), hold end (top), release foot (baseline) move
 * their breakpoint; the gap-end handle (baseline, right end) compresses the
 * whole active part towards the left so the gap grows (see
 * `scaleBreakpoints`). After the drag it snaps back to the right end since
 * the envelope is always normalized to one pass (sum = 1).
 *
 * Emits fresh envelopes only: `preview` on every drag move, `commit` on
 * pointer up (one undo step), `cancel` on Escape during a drag (the parent
 * restores), `update` for discrete changes (preset, repeat).
 */
import { computed, ref, shallowRef } from 'vue';
import { useElementSize } from '@vueuse/core';
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@/components/ui/select';
import type { Envelope } from '~/utils/effects/types';
import {
  ENVELOPE_PRESETS,
  applyEnvelopePreset,
  breakpointsToEnvelope,
  envelopeToBreakpoints,
  matchEnvelopePreset,
  moveBreakpoint,
  normalizeParts,
  scaleBreakpoints,
} from './envelope-presets';
import type { EnvelopeBreakpoints } from './envelope-presets';

const props = defineProps<{
  modelValue: Envelope;
}>();

const emit = defineEmits<{
  preview: [Envelope];
  commit: [Envelope];
  cancel: [];
  update: [Envelope];
  'dropdown-open-change': [boolean];
}>();

// ── Geometry ────────────────────────────────────────────────────────────────

/** SVG height in px. */
const HEIGHT = 84;
/** Fallback width before the element has been measured (e.g. in tests). */
const FALLBACK_WIDTH = 256;
/** Horizontal inset so edge handles are not clipped. */
const PAD_X = 6;
/** Y of the envelope's top (full output). */
const TOP = 12;
/** Y of the baseline (no output). */
const BASE = HEIGHT - 12;
/** Minimum spacing between neighbouring breakpoints while dragging. */
const MIN_SPACING = 0.01;

const container = ref<HTMLElement | null>(null);
const svgEl = ref<SVGSVGElement | null>(null);
const { width: measuredWidth } = useElementSize(container);

/** Current drawing width in px (viewBox width = rendered width, no scaling). */
const width = computed(() => (measuredWidth.value > 0 ? measuredWidth.value : FALLBACK_WIDTH));

/** Maps a pass position (0..1) to an SVG x coordinate. */
function toX(pos: number): number {
  return PAD_X + pos * (width.value - PAD_X * 2);
}

/** Maps a pointer's client x to a pass position (unclamped). */
function clientToPos(clientX: number): number {
  const rect = svgEl.value?.getBoundingClientRect();
  const w = rect && rect.width > 0 ? rect.width : width.value;
  const left = rect?.left ?? 0;
  return (clientX - left - PAD_X) / (w - PAD_X * 2);
}

// ── Drag state ──────────────────────────────────────────────────────────────

/** Which handle is dragged: breakpoint index 0..2 or 3 for the gap end. */
interface DragState {
  handle: number;
  pointerId: number;
  start: EnvelopeBreakpoints;
  /** Last previewed envelope, committed on pointer up. */
  draft: Envelope | null;
  /** Gap-end handle position while dragging it. */
  end: number;
}

const drag = shallowRef<DragState | null>(null);

/** Envelope shown right now: the drag draft or the prop. */
const shown = computed<Envelope>(() => drag.value?.draft ?? props.modelValue);

/** Breakpoints currently drawn. */
const points = computed(() => envelopeToBreakpoints(shown.value));

/** X of the gap-end handle: follows the pointer only while it is dragged. */
const endX = computed(() => toX(drag.value?.handle === 3 ? drag.value.end : 1));

/** Polyline 0 → attack top → hold top → release foot → end. */
const linePath = computed(() => {
  const [b1, b2, b3] = points.value;
  return `M${toX(0)},${BASE} L${toX(b1)},${TOP} L${toX(b2)},${TOP} L${toX(b3)},${BASE} L${toX(1)},${BASE}`;
});

/** Closed area under the polyline. */
const areaPath = computed(() => `${linePath.value} Z`);

/** Handle descriptors in drawing order. */
const handles = computed(() => {
  const [b1, b2, b3] = points.value;
  return [
    { key: 'attack', x: toX(b1), y: TOP, title: 'Attack' },
    { key: 'hold', x: toX(b2), y: TOP, title: 'Hold' },
    { key: 'release', x: toX(b3), y: BASE, title: 'Release' },
    { key: 'gap', x: endX.value, y: BASE, title: 'Gap' },
  ];
});

/** Part labels with rounded percentages. */
const labels = computed(() => {
  const n = normalizeParts(shown.value);
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  return [
    { label: 'Attack', value: pct(n.attack) },
    { label: 'Hold', value: pct(n.hold) },
    { label: 'Release', value: pct(n.release) },
    { label: 'Gap', value: pct(n.gap) },
  ];
});

// ── Preset & repeat ─────────────────────────────────────────────────────────

/** Id of the matching preset, or null for a custom shape. */
const presetId = computed(() => matchEnvelopePreset(shown.value));

/** Label shown in the preset select. */
const presetLabel = computed(() => ENVELOPE_PRESETS.find(p => p.id === presetId.value)?.label ?? 'Custom');

/** Applies a preset; keeps the user's repeat. */
function onPresetChange(value: unknown) {
  if (typeof value !== 'string') return;
  const next = applyEnvelopePreset(props.modelValue, value);
  if (next) emit('update', next);
}

/** Commits a repeat change (integer ≥ 1); invalid input restores the field. */
function onRepeatChange(event: Event) {
  const input = event.target as HTMLInputElement;
  const parsed = Math.round(Number(input.value));
  if (!Number.isFinite(parsed) || parsed < 1) {
    input.value = String(props.modelValue.repeat);
    return;
  }
  input.value = String(parsed);
  if (parsed === props.modelValue.repeat) return;
  emit('update', { ...props.modelValue, repeat: parsed });
}

// ── Pointer handling ────────────────────────────────────────────────────────

/** Starts dragging handle `index` with pointer capture on the svg. */
function onHandleDown(index: number, event: PointerEvent) {
  if (event.button !== 0) return;
  event.preventDefault();
  event.stopPropagation();
  svgEl.value?.focus({ focusVisible: false } as FocusOptions); // pointer focus: no focus ring
  try {
    svgEl.value?.setPointerCapture?.(event.pointerId);
  } catch (err) {
    console.warn('[EnvelopeEditor] pointer capture failed', err);
  }
  drag.value = { handle: index, pointerId: event.pointerId, start: envelopeToBreakpoints(props.modelValue), draft: null, end: 1 };
}

/** Moves the dragged handle horizontally and emits a preview. */
function onPointerMove(event: PointerEvent) {
  const state = drag.value;
  if (!state) return;
  const pos = clientToPos(event.clientX);
  let next: EnvelopeBreakpoints;
  let end = state.end;
  if (state.handle === 3) {
    end = Math.min(1, Math.max(0.05, pos));
    next = scaleBreakpoints(state.start, end);
  } else {
    next = moveBreakpoint(state.start, state.handle, pos, MIN_SPACING);
  }
  const draft = breakpointsToEnvelope(next, props.modelValue.repeat);
  drag.value = { ...state, draft, end };
  emit('preview', { ...draft });
}

/** Ends the drag; commits when the handle actually moved. */
function onPointerUp(event: PointerEvent) {
  const state = drag.value;
  if (!state) return;
  releaseCapture(event.pointerId);
  drag.value = null;
  if (state.draft) emit('commit', { ...state.draft });
}

/** Releases pointer capture, ignoring environments without support. */
function releaseCapture(pointerId: number) {
  try {
    if (svgEl.value?.hasPointerCapture?.(pointerId)) svgEl.value.releasePointerCapture(pointerId);
  } catch (err) {
    console.warn('[EnvelopeEditor] pointer release failed', err);
  }
}

/**
 * Escape during a drag cancels it; Backspace/Delete never leave the editor
 * so the panel's delete shortcut doesn't fire while it has focus.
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
  if (event.key === 'Backspace' || event.key === 'Delete') event.stopPropagation();
}
</script>

<template>
  <div class="flex flex-col gap-1.5 w-full" @keydown="onKeydown">
    <!-- Row 1: preset select + repeat -->
    <div class="flex items-center gap-1">
      <div class="flex-1 min-w-0">
        <Select
          :model-value="presetId ?? undefined"
          @update:model-value="onPresetChange"
          @update:open="v => emit('dropdown-open-change', v)"
        >
          <SelectTrigger class="w-full !h-7 !min-h-7 py-0 px-2 text-xs bg-background" data-testid="envelope-preset">
            <SelectValue>{{ presetLabel }}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem v-for="preset in ENVELOPE_PRESETS" :key="preset.id" :value="preset.id" class="text-xs">
              {{ preset.label }}
            </SelectItem>
          </SelectContent>
        </Select>
      </div>
      <label
        class="flex-none flex items-center h-7 w-14 rounded-md border border-input bg-background shadow-xs px-2 gap-0.5 focus-within:border-ring focus-within:ring-ring/50 focus-within:ring-[3px]"
        title="Repeat"
      >
        <input
          :value="modelValue.repeat"
          type="number"
          min="1"
          step="1"
          aria-label="Repeat"
          data-testid="envelope-repeat"
          class="w-full min-w-0 bg-transparent text-xs font-mono outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
          @change="onRepeatChange"
          @keydown.enter="($event.target as HTMLInputElement).blur()"
        >
        <span class="text-xs text-muted-foreground">×</span>
      </label>
    </div>

    <!-- Row 2: curve -->
    <div ref="container" class="w-full">
      <svg
        ref="svgEl"
        :width="width"
        :height="HEIGHT"
        :viewBox="`0 0 ${width} ${HEIGHT}`"
        tabindex="0"
        class="block outline-none rounded-sm focus-visible:ring-ring/50 focus-visible:ring-[3px] select-none touch-none"
        data-testid="envelope-svg"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointercancel="onPointerUp"
      >
        <!-- Dashed guides at the three breakpoints -->
        <line
          v-for="(h, i) in handles.slice(0, 3)"
          :key="`guide-${i}`"
          :x1="h.x"
          :x2="h.x"
          y1="4"
          :y2="HEIGHT - 4"
          class="stroke-border"
          stroke-dasharray="2 3"
        />
        <!-- Baseline -->
        <line :x1="0" :x2="width" :y1="BASE" :y2="BASE" class="stroke-border" />
        <!-- Area + curve in the effect accent color -->
        <path :d="areaPath" fill="var(--modifier, #6f9fd8)" fill-opacity="0.18" />
        <path :d="linePath" fill="none" stroke="var(--modifier, #6f9fd8)" stroke-width="2" stroke-linejoin="round" />
        <!-- Handles -->
        <circle
          v-for="(h, i) in handles"
          :key="h.key"
          :data-handle="h.key"
          :cx="h.x"
          :cy="h.y"
          r="5"
          fill="white"
          stroke="var(--modifier, #6f9fd8)"
          stroke-width="2"
          class="cursor-ew-resize"
          @pointerdown="onHandleDown(i, $event)"
        >
          <title>{{ h.title }}</title>
        </circle>
      </svg>
    </div>

    <!-- Row 3: part labels -->
    <div class="grid grid-cols-4 gap-0.5 text-center">
      <span v-for="l in labels" :key="l.label" class="text-[10px] text-muted-foreground leading-tight" :data-label="l.label">
        {{ l.label }}
        <b class="block font-mono font-normal text-[10.5px] text-foreground">{{ l.value }}</b>
      </span>
    </div>
  </div>
</template>

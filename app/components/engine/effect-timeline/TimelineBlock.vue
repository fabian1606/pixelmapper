<script setup lang="ts">
/**
 * One element block of the timeline in one pass (approved T-A): a step with
 * its fade ramp and colour swatch, a motion segment with its kind icon and
 * name, or a texture with its strength curve. Active-group blocks are blue
 * (selected: primary border + edge grips), inactive groups grey and 12 px.
 * Ghost blocks (repetitions) are faint, dashed and never show handles.
 *
 * Emits `press` with the part under the pointer; the timeline decides what
 * the press does (select, drag, select the original of a ghost).
 */
import { computed } from 'vue';
import type { EffectLayer, MotionKind, TextureKind } from '~/utils/effects/types';
import type { ViewFace } from '~/utils/views/view-faces';
import { KIND_NAMES } from './timeline-geometry';
import { axisPct } from './timeline-view';
import type { TimelineView } from './timeline-view';
import { Activity, CircleDashed, Grid3x3, MoveRight, RotateCw, Sparkles, Waves, Zap } from 'lucide-vue-next';

/** Which part of a block was pressed. */
export type BlockPart = 'body' | 'start' | 'end';

const props = defineProps<{
  layer: EffectLayer;
  /** Element id (steps: index as string). */
  id: string;
  /** Visible axis span of the block in this pass. */
  start: number;
  end: number;
  /** Full (unclipped) axis span, so ramps and curves keep their shape when cut. */
  fullStart: number;
  fullEnd: number;
  /** Visible window of the lane (zoom). */
  view: TimelineView;
  top: number;
  height: number;
  /** Block of the active tab's group (blue, tall). */
  active: boolean;
  /** Repetition of the original (faint, no handles). */
  ghost: boolean;
  /** Pingpong pass: drawn right → left. */
  mirrored: boolean;
  selected: boolean;
  /** Copy or original of the selected element (rule 3 highlight). */
  highlighted: boolean;
  /** Steps: colour of the step (swatch, tint). */
  color?: string;
  /** Steps: number shown in the block ("1"). */
  label?: string;
  kind?: MotionKind | TextureKind;
  /** View face of a segment / texture when not top: a small face label ("FRONT"). */
  face?: ViewFace;
  /** Steps: fade-in ramp as a fraction of the block (0–1). */
  fade?: number;
  /** Textures: strength curve path (viewBox 0 0 100 100). */
  curve?: string;
  /** Edge handles (original blocks of the active group only). */
  startHandle?: boolean;
  endHandle?: boolean;
}>();

const emit = defineEmits<{ press: [event: PointerEvent, part: BlockPart] }>();

/** Kind icons (same glyphs as the canvas toolbar). */
const KIND_ICONS = {
  travel: MoveRight,
  expand: CircleDashed,
  rotate: RotateCw,
  pattern: Grid3x3,
  pulse: Activity,
  noise: Waves,
  sparkle: Sparkles,
  strobe: Zap,
} as const;

const icon = computed(() => (props.kind ? KIND_ICONS[props.kind] : null));
const name = computed(() => (props.kind ? KIND_NAMES[props.kind] : props.label ?? ''));

/**
 * Box placement (percentages of the visible window; the lane clips what
 * lies outside when zoomed in). Inactive bars get a transparent
 * 2 px border above and below (background clipped to the padding box), so
 * the 12 px bar has a 16 px hit area (approved T-A).
 */
const boxStyle = computed(() => ({
  left: `${axisPct(props.view, props.start)}%`,
  width: `${axisPct(props.view, props.end) - axisPct(props.view, props.start)}%`,
  top: `${props.active ? props.top : props.top - 2}px`,
  height: `${props.height}px`,
}));

/** Inner layer spanning the full block, relative to the visible box. */
const fullStyle = computed(() => {
  const vis = props.end - props.start;
  if (!(vis > 0)) return {};
  return {
    left: `${((props.fullStart - props.start) / vis) * 100}%`,
    width: `${((props.fullEnd - props.fullStart) / vis) * 100}%`,
  };
});

/** Fade ramp polygon (rises from the block start; mirrored passes fade from the right). */
const rampPoints = computed(() => {
  const f = Math.min(1, Math.max(0, props.fade ?? 0)) * 100;
  return props.mirrored ? `100,0 ${100 - f},0 100,100` : `0,0 ${f},0 0,100`;
});

/** Box classes per state (colours of the approved mockup via theme tokens). */
const boxClass = computed(() => {
  if (!props.active) {
    const hit = 'box-content border-y-2 border-x-0 border-transparent bg-clip-padding cursor-pointer';
    return props.ghost ? `${hit} bg-muted-foreground/15` : `${hit} bg-muted-foreground/30 hover:bg-muted-foreground/45`;
  }
  const base = props.ghost ? 'opacity-50 border-dashed' : '';
  if (props.selected && !props.ghost) return `${base} tl-fx-bg-strong border-2 border-primary`;
  return `${base} tl-fx-bg border tl-fx-border`;
});
</script>

<template>
  <div
    class="tl-block absolute select-none overflow-hidden"
    :class="[active ? 'rounded-md' : 'rounded-[3px]', boxClass, highlighted && !selected ? 'outline outline-1 outline-dashed outline-primary/70' : '']"
    :style="boxStyle"
    :data-layer="layer"
    :data-id="id"
    :data-ghost="ghost || undefined"
    :data-selected="selected || undefined"
    :data-highlighted="highlighted || undefined"
    data-testid="timeline-block"
    @pointerdown.stop="emit('press', $event, 'body')"
  >
    <!-- Full-block layer: tint, ramp and curve keep their shape when cut. -->
    <div class="pointer-events-none absolute inset-y-0" :style="fullStyle">
      <div v-if="layer === 'steps' && color && active" class="absolute inset-0 opacity-35" :style="{ background: color }" />
      <svg v-if="layer === 'steps' && fade" class="absolute inset-0 h-full w-full" viewBox="0 0 100 100" preserveAspectRatio="none">
        <polygon :points="rampPoints" :class="active ? 'fill-foreground/20' : 'fill-muted-foreground/40'" />
      </svg>
      <svg v-if="curve" class="absolute inset-0 h-full w-full" viewBox="0 0 100 100" preserveAspectRatio="none" :style="mirrored ? { transform: 'scaleX(-1)' } : undefined">
        <path :d="curve" :class="active ? 'tl-fx-fill' : 'fill-muted-foreground/40'" />
      </svg>
    </div>

    <!-- Content: swatch / kind icon + name (active group only). -->
    <div v-if="active && !ghost" class="pointer-events-none relative flex h-full items-center gap-1.5 px-2 text-[11.5px] text-foreground" :class="selected ? 'font-semibold' : ''">
      <span v-if="layer === 'steps' && color" class="size-2.5 shrink-0 rounded-sm border border-foreground/30" :style="{ background: color }" />
      <component :is="icon" v-if="icon" class="size-3.5 shrink-0" :class="selected ? 'text-foreground' : 'tl-fx-text'" />
      <span class="truncate">{{ name }}</span>
      <!-- Face of a non-top element: tiny, muted small caps after the name. -->
      <span v-if="face" class="shrink-0 text-[9px] font-medium uppercase tracking-wide text-muted-foreground" data-face-label>{{ face }}</span>
    </div>

    <!-- Selected: primary grips at both edges (mockup). -->
    <template v-if="selected && active && !ghost">
      <span class="pointer-events-none absolute left-px top-[7px] bottom-[7px] w-[3px] rounded-full bg-primary/90" />
      <span class="pointer-events-none absolute right-px top-[7px] bottom-[7px] w-[3px] rounded-full bg-primary/90" />
    </template>

    <!-- Edge handles (rule 23); 6 px hit zones. -->
    <span
      v-if="startHandle"
      class="absolute inset-y-0 left-0 w-1.5 cursor-ew-resize"
      data-testid="timeline-handle-start"
      @pointerdown.stop="emit('press', $event, 'start')"
    />
    <span
      v-if="endHandle"
      class="absolute inset-y-0 right-0 w-1.5 cursor-ew-resize"
      data-testid="timeline-handle-end"
      @pointerdown.stop="emit('press', $event, 'end')"
    />
  </div>
</template>

<style scoped>
/* Effect blue of the approved mockup (FX #6f9fd8, FXH #9cc3f2). */
.tl-fx-bg { background-color: rgb(111 159 216 / 0.16); }
.tl-fx-bg-strong { background-color: rgb(111 159 216 / 0.3); }
.tl-fx-border { border-color: #6f9fd8; }
.tl-fx-text { color: #9cc3f2; }
.tl-fx-fill { fill: rgb(111 159 216 / 0.35); }
</style>

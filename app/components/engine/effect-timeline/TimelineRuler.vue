<script setup lang="ts">
/**
 * Ruler of the effect timeline: bars and beats (or seconds in time mode)
 * from `rulerTicks`, limited to the visible window and thinned to the lane
 * width — zooming in shows finer ticks (down to 1/16 beat), which are also
 * the snap grid. Bars are taller and labelled with their number; beats get
 * their "Bar.Beat" label once there is room (approved T-A mockup).
 */
import { computed } from 'vue';
import { rulerTicks } from '~/utils/effects/timeline-layout';
import type { TimeUnit } from '~/utils/effects/timing';
import { LABEL_WIDTH_PX, LANE_PAD_LEFT_PX, LANE_PAD_RIGHT_PX, RULER_HEIGHT_PX } from './timeline-geometry';
import { axisPct, viewTickStep } from './timeline-view';
import type { TimelineView } from './timeline-view';

const props = defineProps<{
  total: number;
  unit: TimeUnit;
  /** Visible window (zoom). */
  view: TimelineView;
  /** Lane width in px (thins the ticks). */
  laneWidth: number;
}>();

/** Minimum px between two beat labels. */
const BEAT_LABEL_MIN_PX = 36;

const ticks = computed(() => {
  const step = viewTickStep(props.view, props.unit, props.laneWidth);
  return rulerTicks(props.total, props.unit, step, props.view.start, props.view.start + props.view.span);
});

/** Beats are labelled when a beat is wide enough on screen. */
const beatLabels = computed(() => {
  if (props.unit === 'time' || !(props.view.span > 0)) return false;
  return props.laneWidth / props.view.span >= BEAT_LABEL_MIN_PX;
});

/** Label of a tick: bar number (or seconds), beats when zoomed in; none at the axis end. */
function label(tick: { major: boolean; label: string; pos: number }): string {
  if (tick.pos >= props.total - 1e-9) return '';
  if (tick.major) return tick.label;
  return beatLabels.value && tick.label ? tick.label : '';
}

</script>

<template>
  <div class="relative flex shrink-0 border-b border-border/60" :style="{ height: `${RULER_HEIGHT_PX}px` }" data-testid="timeline-ruler">
    <div class="shrink-0 bg-muted/30" :style="{ width: `${LABEL_WIDTH_PX}px` }" />
    <div class="relative min-w-0 flex-1 overflow-x-clip" :style="{ marginLeft: `${LANE_PAD_LEFT_PX}px`, marginRight: `${LANE_PAD_RIGHT_PX}px` }">
      <template v-for="tick in ticks" :key="tick.pos">
        <span
          class="absolute bottom-0 w-px"
          :class="tick.major ? 'top-1.5 bg-muted-foreground/50' : 'top-3.5 bg-muted-foreground/25'"
          :style="{ left: `${axisPct(view, tick.pos)}%` }"
        />
        <span
          v-if="label(tick)"
          class="pointer-events-none absolute top-0.5 select-none whitespace-nowrap font-mono text-[10px] leading-none"
          :class="tick.major ? 'text-muted-foreground' : 'text-muted-foreground/60'"
          :style="{ left: `calc(${axisPct(view, tick.pos)}% + 4px)` }"
        >{{ label(tick) }}</span>
      </template>
    </div>
  </div>
</template>

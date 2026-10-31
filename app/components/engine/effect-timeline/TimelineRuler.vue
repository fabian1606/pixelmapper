<script setup lang="ts">
/**
 * Ruler of the effect timeline: bars and beats (or seconds in time mode)
 * from `rulerTicks`, thinned to the lane width. Bars are taller and
 * labelled with their number (approved T-A mockup).
 */
import { computed } from 'vue';
import { rulerTicks } from '~/utils/effects/timeline-layout';
import type { TimeUnit } from '~/utils/effects/timing';
import { LABEL_WIDTH_PX, LANE_PAD_LEFT_PX, LANE_PAD_RIGHT_PX, RULER_HEIGHT_PX, RULER_MIN_TICK_PX } from './timeline-geometry';

const props = defineProps<{
  total: number;
  unit: TimeUnit;
  /** Lane width in px (thins the ticks). */
  laneWidth: number;
}>();

const ticks = computed(() => {
  const minStep = props.laneWidth > 0 ? (RULER_MIN_TICK_PX * props.total) / props.laneWidth : 0;
  return rulerTicks(props.total, props.unit, minStep);
});

/** Label of a major tick: the bar number, or the seconds in time mode. */
function label(tick: { major: boolean; label: string; pos: number }): string {
  if (!tick.major || tick.pos >= props.total - 1e-9) return '';
  return tick.label;
}
</script>

<template>
  <div class="relative flex shrink-0 border-b border-border/60" :style="{ height: `${RULER_HEIGHT_PX}px` }" data-testid="timeline-ruler">
    <div class="shrink-0 bg-muted/30" :style="{ width: `${LABEL_WIDTH_PX}px` }" />
    <div class="relative min-w-0 flex-1" :style="{ marginLeft: `${LANE_PAD_LEFT_PX}px`, marginRight: `${LANE_PAD_RIGHT_PX}px` }">
      <template v-for="tick in ticks" :key="tick.pos">
        <span
          class="absolute bottom-0 w-px"
          :class="tick.major ? 'top-1.5 bg-muted-foreground/50' : 'top-3.5 bg-muted-foreground/25'"
          :style="{ left: `${(tick.pos / total) * 100}%` }"
        />
        <span
          v-if="label(tick)"
          class="pointer-events-none absolute top-0.5 select-none font-mono text-[10px] leading-none text-muted-foreground"
          :style="{ left: `calc(${(tick.pos / total) * 100}% + 4px)` }"
        >{{ label(tick) }}</span>
      </template>
    </div>
  </div>
</template>

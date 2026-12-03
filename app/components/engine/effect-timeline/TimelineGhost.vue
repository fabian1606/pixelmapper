<script setup lang="ts">
/**
 * Background of one repetition (ghost pass) or the once-hold continuation of
 * a layer in the timeline (design "Timing und Wiederholungen", approved
 * notation P): hatched with a repeat icon (ping-pong icon when mirrored) and
 * a zigzag right edge when the common restart cuts it; once & hold is a flat
 * dashed line in the last element's colour.
 *
 * Purely visual: the ghost's element blocks are drawn on top by the group
 * and are the click targets (a click selects the original, rule 3).
 */
import { computed } from 'vue';
import type { LayerPass } from '~/utils/effects/timeline-layout';
import { zigzagClipPath } from './timeline-geometry';
import { axisPct } from './timeline-view';
import type { TimelineView } from './timeline-view';
import { ArrowLeftRight, Repeat } from 'lucide-vue-next';

const props = defineProps<{
  pass: LayerPass;
  /** Visible window of the lane (zoom). */
  view: TimelineView;
  /** Bar height in px (26 active, 12 inactive). */
  height: number;
  /** Top offset in px inside the group. */
  top: number;
  /** Colour of the once-hold continuation (last element). */
  holdColor?: string;
}>();

/** Horizontal placement as percentages of the visible window. */
const boxStyle = computed(() => {
  const left = axisPct(props.view, props.pass.start);
  const width = axisPct(props.view, props.pass.end) - left;
  return {
    left: `${left}%`,
    width: `${width}%`,
    top: `${props.top}px`,
    height: `${props.height}px`,
    clipPath: props.pass.cut ? zigzagClipPath(props.height) : undefined,
  };
});

/** Icon only at a visible pass start and when the bar is tall enough. */
const showIcon = computed(() => props.height >= 10 && !props.pass.clipStart);
</script>

<template>
  <div
    v-if="pass.kind === 'hold'"
    class="tl-hold pointer-events-none absolute flex items-center"
    :style="boxStyle"
    data-testid="timeline-hold"
  >
    <div class="w-full border-t-2 border-dashed opacity-70" :style="{ borderColor: holdColor ?? 'currentColor' }" />
  </div>
  <div
    v-else
    class="tl-ghost pointer-events-none absolute rounded-[3px] border border-dashed border-muted-foreground/40"
    :class="{ 'rounded-r-none border-r-0': pass.cut }"
    :style="boxStyle"
    :data-mirrored="pass.mirrored || undefined"
    :data-cut="pass.cut || undefined"
    data-testid="timeline-ghost"
  >
    <component
      :is="pass.mirrored ? ArrowLeftRight : Repeat"
      v-if="showIcon"
      class="absolute left-1 top-1/2 -translate-y-1/2 text-muted-foreground"
      :style="{ width: `${Math.min(14, height - 2)}px`, height: `${Math.min(14, height - 2)}px` }"
    />
  </div>
</template>

<style scoped>
/* Hatch of the mockup (`#hatch`): 45° stripes on the surface. */
.tl-ghost {
  background-image: repeating-linear-gradient(
    45deg,
    color-mix(in oklab, var(--muted-foreground) 28%, transparent) 0 2px,
    transparent 2px 6px
  );
}
</style>

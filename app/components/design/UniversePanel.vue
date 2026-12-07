<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useUniverseInspector } from '~/composables/use-universe-inspector';
import { useEngineStore } from '~/stores/engine-store';
import type { ChannelGroup } from './universe-channel-groups';
import {
  channelX,
  layoutGroups,
  windowGroups,
  windowRange,
  FADER_STRIDE,
  FADER_GAP,
  SEPARATOR_LINE_OFFSET,
} from './universe-panel-window';
import DmxChannelFader from './DmxChannelFader.vue';

const props = defineProps<{
  universe: number;
  active?: boolean;
}>();

const engineStore = useEngineStore();
const { buildChannelGroups, setOverride, isOverridden } = useUniverseInspector();

const groups = computed(() => buildChannelGroups(props.universe));
/** Left edge of every group (the panel positions groups itself, see universe-panel-window.ts). */
const layout = computed(() => layoutGroups(groups.value));

// ── Horizontal window ───────────────────────────────────────────────────────

const scrollRef = ref<HTMLElement | null>(null);
/** Mounted pixel range of the content; moves in steps, not per scrolled pixel. */
const range = ref<[number, number]>([0, 0]);
/** Viewport width used before the first measurement and without layout (tests). */
const FALLBACK_VIEWPORT_WIDTH = 1920;
/** Horizontal padding of the scroll element (`px-3`). */
const SCROLL_PADDING = 12;
let viewportWidth = 0;
let scrollFrame = 0;
let resizeObserver: ResizeObserver | null = null;

/** Recompute the mounted range from the scroll position; writes only when it moved a step. */
function updateRange() {
  const el = scrollRef.value;
  const left = el ? Math.max(0, el.scrollLeft - SCROLL_PADDING) : 0;
  const [from, to] = windowRange(left, viewportWidth || FALLBACK_VIEWPORT_WIDTH);
  if (from !== range.value[0] || to !== range.value[1]) range.value = [from, to];
}
updateRange();

/** At most one range update per frame while scrolling. */
function onScroll() {
  if (scrollFrame) return;
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = 0;
    updateRange();
  });
}

onMounted(() => {
  const el = scrollRef.value;
  if (!el) return;
  viewportWidth = el.clientWidth;
  updateRange();
  if (typeof ResizeObserver === 'undefined') return;
  // The observer reports the width, so no layout is forced on resize.
  resizeObserver = new ResizeObserver((entries) => {
    viewportWidth = entries[0]?.contentRect.width ?? viewportWidth;
    updateRange();
  });
  resizeObserver.observe(el);
});

onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  if (scrollFrame) cancelAnimationFrame(scrollFrame);
});

// A new universe starts at its first channel (the panel is reused, not remounted).
watch(() => props.universe, () => {
  const el = scrollRef.value;
  if (el && el.scrollLeft !== 0) el.scrollLeft = 0;
  updateRange();
});

/** The groups and fader slices that are mounted. */
const windowed = computed(() => windowGroups(groups.value, layout.value, range.value[0], range.value[1]));

function handleFaderUpdate(bufferIndex: number, value: number) {
  setOverride(bufferIndex, value);
}

function groupIsSelected(group: ChannelGroup) {
  if (!group.isAssigned) return false;
  // All channels of a group belong to one fixture.
  const fixture = group.channels[0]?.fixture;
  return !!fixture && engineStore.selectedIds.has(fixture.id);
}

/** Scroll the fader of `bufferIndex` to the left edge (computed position; the fader may not be mounted). */
function scrollToChannel(bufferIndex: number) {
  const el = scrollRef.value;
  if (!el) return;
  const x = channelX(groups.value, layout.value, bufferIndex);
  if (x < 0) return;
  el.scrollTo({ left: x + SCROLL_PADDING, behavior: 'smooth' });
}

defineExpose({ scrollToChannel });
</script>

<template>
  <div ref="scrollRef" class="flex-1 min-h-0 overflow-x-auto overflow-y-hidden px-3 pb-3" @scroll.passive="onScroll">
    <div class="relative h-full" :style="{ width: layout.total + 'px' }">
      <template v-for="item in windowed" :key="item.group.channels[0]?.localAddress">
        <div class="absolute top-1 bottom-0 flex flex-col" :style="{ left: item.x + 'px', width: item.width + 'px' }">
          <!-- Group banner (only if assigned) -->
          <div
            v-if="item.group.isAssigned"
            class="text-[10px] font-bold text-center px-2 py-1 mb-1 rounded-sm truncate border transition-all"
            :class="groupIsSelected(item.group)
              ? 'bg-amber-400/20 text-amber-400 border-amber-500/40 shadow-[0_0_10px_rgba(251,191,36,0.1)]'
              : 'bg-muted/40 text-muted-foreground border-border/40'"
            :title="item.group.label"
          >
            {{ item.group.label }}
          </div>
          <div v-else class="h-[21px] mb-1" />

          <!-- Mounted fader slice; the padding stands in for the faders left of it. -->
          <div class="flex gap-0.5" :style="{ paddingLeft: item.first * FADER_STRIDE + 'px' }">
            <DmxChannelFader
              v-for="ch in item.channels"
              :key="ch.localAddress"
              :data-buffer-index="ch.bufferIndex"
              :channel-info="ch"
              :is-overridden="isOverridden(ch.bufferIndex)"
              :active="props.active"
              @update:value="(v) => handleFaderUpdate(ch.bufferIndex, v)"
              @clear-override="engineStore.clearOverride(ch.bufferIndex)"
            />
          </div>
        </div>

        <div
          v-if="item.separator"
          class="absolute top-7 bottom-0 w-px bg-border/20"
          :style="{ left: item.x + item.width + FADER_GAP + SEPARATOR_LINE_OFFSET + 'px' }"
        />
      </template>
    </div>
  </div>
</template>

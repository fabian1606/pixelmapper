<script setup lang="ts">
/**
 * Channel rows of one property section (`FixturePropertiesChannelList`).
 *
 * Short lists render every row. Long ones (a 170-head strip has 510 rows)
 * render only the rows in and around the visible part of the panel's
 * scroll area (`useWindowedRows`); spacers stand in for the others, so the
 * scroll height and every row position stay exactly as with all rows. The
 * row containing the focus always stays rendered (an input keeps its focus
 * while scrolled away). Rows of differing heights (e.g. extension badges)
 * fall back to rendering every row.
 */
import { computed, onMounted, ref, shallowRef } from 'vue';
import type { ChannelEntry } from './composables/use-channel-sections';
import type { ChannelType } from '~/utils/engine/types';
import type { Fixture } from '~/utils/engine/core/fixture';
import { useWindowedRows } from '~/composables/use-windowed-rows';
import { channelRowRange, gapSpacerHeight, ROW_WINDOW_MIN } from './channel-row-window';
import FixturePropertyControl from './FixturePropertyControl.vue';

const props = defineProps<{
  entries: ChannelEntry[];
  activeStep: number;
}>();

const emit = defineEmits<{
  (e: 'before-change', fixtures: Fixture[]): void;
  (e: 'open-limits', payload: { channelType: ChannelType; oflChannelName?: string; fixtures: Fixture[] }): void;
}>();

/** The rows' container (top edge = top of row 0). */
const listRef = ref<HTMLElement | null>(null);
/** Scroll area viewport the panel scrolls in (found once mounted). */
const scroller = shallowRef<HTMLElement | null>(null);
/** False once rendered rows of different heights were measured: render all. */
const uniform = ref(true);
/** Index of the row holding the focus, or -1. */
const focusedIndex = ref(-1);

/** True when this list is windowed. */
const windowed = computed(() => uniform.value && props.entries.length > ROW_WINDOW_MIN);

const rowWindow = useWindowedRows({
  count: () => (windowed.value ? props.entries.length : 0),
  scroller: () => scroller.value,
  body: () => listRef.value,
  rows: () => renderedRows(),
});

/** Rendered row elements, in order (spacers excluded). */
function renderedRows(): HTMLElement[] {
  const el = listRef.value;
  if (!el) return [];
  const rows = [...el.children].filter((c): c is HTMLElement => !(c as HTMLElement).dataset.rowSpacer);
  checkUniform(rows);
  measureGap(rows);
  return rows;
}

/** Switches to rendering every row when the rendered rows differ in height. */
function checkUniform(rows: HTMLElement[]): void {
  if (!windowed.value || rows.length < 2) return;
  const h0 = rows[0]!.getBoundingClientRect().height;
  if (rows.some(r => Math.abs(r.getBoundingClientRect().height - h0) > 0.5)) uniform.value = false;
}

/** Rendered range `[start, end)`: the window, widened to the focused row. */
const range = computed(() => windowed.value
  ? channelRowRange(rowWindow.start.value, rowWindow.end.value, focusedIndex.value)
  : { start: 0, end: props.entries.length });

/** Gap between rows (the list's `space-y-0.5`), measured from the rendered rows. */
const gap = ref(0);
function measureGap(rows: HTMLElement[]): void {
  if (rows.length < 2) return;
  const a = rows[0]!.getBoundingClientRect();
  const b = rows[1]!.getBoundingClientRect();
  if (a.height > 0) gap.value = Math.max(0, b.top - a.bottom);
}

/** Spacer heights replacing the rows above / below the rendered range. */
const topSpacer = computed(() => gapSpacerHeight(range.value.start, rowWindow.pitch.value, gap.value));
const bottomSpacer = computed(() => gapSpacerHeight(props.entries.length - range.value.end, rowWindow.pitch.value, gap.value));

/**
 * Row keys: the former `type:name` key, made unique by its occurrence
 * (a strip repeats `RED:Red` per head; duplicate keys would let the keyed
 * patch misplace rows when the window moves).
 */
const keys = computed(() => {
  const seen = new Map<string, number>();
  return props.entries.map((entry) => {
    const base = `${entry.channelType}:${entry.oflChannelName}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return n === 0 ? base : `${base}#${n}`;
  });
});

/** Entries of the rendered range with their list index and key. */
const visible = computed(() => {
  const { start, end } = range.value;
  return props.entries.slice(start, end).map((entry, i) => ({ entry, index: start + i, key: keys.value[start + i]! }));
});

/** Tracks the focused row (focus moves between rows or leaves the list). */
function onFocusIn(e: FocusEvent): void {
  const row = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-row-index]');
  focusedIndex.value = row ? Number(row.dataset.rowIndex) : -1;
}
function onFocusOut(e: FocusEvent): void {
  const next = e.relatedTarget as Node | null;
  if (!next || !listRef.value?.contains(next)) focusedIndex.value = -1;
}

onMounted(() => {
  scroller.value = listRef.value?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]') ?? null;
  rowWindow.measure();
  rowWindow.update();
});
</script>

<template>
  <div ref="listRef" class="space-y-0.5" @focusin="onFocusIn" @focusout="onFocusOut">
    <div v-if="windowed && range.start > 0" data-row-spacer="top" :style="{ height: `${topSpacer}px` }" />
    <FixturePropertyControl
      v-for="row in visible"
      :key="row.key"
      :data-row-index="windowed ? row.index : undefined"
      :type="row.entry.channelType"
      :oflChannelName="row.entry.oflChannelName"
      :fixtures="row.entry.fixtures"
      :active-step="activeStep"
      @before-change="emit('before-change', $event)"
      @open-limits="emit('open-limits', $event)"
    />
    <div v-if="windowed && range.end < entries.length" data-row-spacer="bottom" :style="{ height: `${bottomSpacer}px` }" />
  </div>
</template>

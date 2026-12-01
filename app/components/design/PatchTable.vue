<script setup lang="ts">
import { computed, ref } from 'vue';
import type { ComponentPublicInstance } from 'vue';
import { useEngineStore } from '~/stores/engine-store';
import { useWindowedRows } from '~/composables/use-windowed-rows';
import { useColumnWidthRows } from '~/composables/use-column-width-rows';
import { sortByPatchAddress } from '~/utils/table/sort-by-address';
import { indexColumnCandidates } from '~/utils/table/index-column-candidates';
import type { TextMeasurer } from '~/utils/table/text-width-candidates';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { ScrollArea } from '@/components/ui/scroll-area';

const engineStore = useEngineStore();

// Patch order: (universe, local address), stable; O(n) when already sorted.
const sortedFixtures = computed(() => sortByPatchAddress(engineStore.flatFixtures));

function isSelected(id: string | number) {
  return engineStore.selectedIds.has(id);
}

function toggleSelection(id: string | number, event: MouseEvent) {
  if (event.shiftKey || event.ctrlKey || event.metaKey) {
    const next = new Set(engineStore.selectedIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    engineStore.selectedIds = next;
  } else {
    engineStore.selectedIds = new Set([id]);
  }
}

// ── Windowing ──────────────────────────────────────────────────────────────
// Only rows in/near the viewport are rendered; spacer rows keep the total
// height and row positions, hidden width rows keep the column widths of the
// full table (see use-windowed-rows.ts / use-column-width-rows.ts).

const rootRef = ref<HTMLElement | null>(null);
const bodyRef = ref<ComponentPublicInstance | null>(null);

/** The `<tbody>` element. */
const bodyEl = () => (bodyRef.value?.$el as HTMLElement | undefined) ?? null;

/** Rendered fixture rows (auxiliary width/spacer rows are excluded). */
const renderedRows = () => {
  const body = bodyEl();
  return body ? Array.from(body.querySelectorAll<HTMLElement>(':scope > tr:not([data-table-aux])')) : [];
};

const windowed = useWindowedRows({
  count: () => sortedFixtures.value.length,
  scroller: () => rootRef.value?.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]') ?? null,
  body: bodyEl,
  rows: renderedRows,
});

/** Fixtures of the rendered window. */
const windowFixtures = computed(() =>
  sortedFixtures.value.slice(windowed.start.value, windowed.end.value),
);

/** Column keys of the width rows, in display order. */
const WIDTH_COLUMNS = ['index', 'name', 'manufacturer', 'fixtureType', 'universe', 'localAddress', 'channels'] as const;
type WidthColumn = (typeof WIDTH_COLUMNS)[number];

/**
 * Feeds every text of a column to `add`, exactly as the cells render it.
 * Numeric columns pass each distinct value once (the widest-text search
 * only needs the distinct set); the index column passes only the numbers
 * that can be the widest (see index-column-candidates.ts).
 */
function collectColumnTexts(key: WidthColumn, add: (text: string) => void, measurer: TextMeasurer): void {
  const list = sortedFixtures.value;
  const n = list.length;
  switch (key) {
    case 'index':
      for (const text of indexColumnCandidates(n, (d) => measurer.estimate(String(d)), '#')) add(text);
      return;
    case 'name':
      for (let i = 0; i < n; i++) add(String(list[i]!.name ?? ''));
      return;
    case 'manufacturer':
      for (let i = 0; i < n; i++) add(list[i]!.manufacturer || 'Generic');
      return;
    case 'fixtureType':
      for (let i = 0; i < n; i++) add(list[i]!.fixtureType || 'Standard');
      return;
    default: {
      const seen = new Set<number>();
      for (let i = 0; i < n; i++) {
        const f = list[i]!;
        const v = key === 'channels' ? f.channels.length : f[key];
        if (seen.has(v)) continue;
        seen.add(v);
        add(key === 'channels' ? `${v}ch` : String(v));
      }
    }
  }
}

const widthRows = useColumnWidthRows<WidthColumn>({
  columns: () => WIDTH_COLUMNS,
  // The index column only changes with the row count.
  source: (key) => (key === 'index' ? sortedFixtures.value.length : sortedFixtures.value),
  collect: collectColumnTexts,
  body: bodyEl,
  active: () => sortedFixtures.value.length > 0,
});

/** Inline style collapsing a width-row cell to zero height (width kept). */
const WIDTH_CELL_STYLE = { paddingTop: '0', paddingBottom: '0', height: '0', lineHeight: '0' };

/** Border colour class of the spacer above the window (= last skipped row). */
const topSpacerBorder = computed(() => {
  const prev = sortedFixtures.value[windowed.start.value - 1];
  return prev && isSelected(prev.id) ? 'border-amber-500/40' : 'border-border/40';
});
</script>

<template>
  <div ref="rootRef" class="flex-1 min-h-0 h-full flex flex-col bg-background overflow-hidden font-sans">
    <ScrollArea class="flex-1 h-full w-full">
      <Table>
        <TableHeader class="sticky top-0 bg-background z-10 shadow-sm">
          <TableRow>
            <TableHead class="w-[80px] pl-4">ID</TableHead>
            <TableHead>Fixture Name</TableHead>
            <TableHead>Type</TableHead>
            <TableHead>Mode</TableHead>
            <TableHead class="text-center w-[60px]">Univ</TableHead>
            <TableHead class="text-center w-[80px]">Address</TableHead>
            <TableHead class="text-right w-[100px] pr-6">Channels</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody ref="bodyRef">
          <!-- Invisible zero-height rows holding each column's widest texts -->
          <template v-if="sortedFixtures.length > 0">
            <tr
              v-for="(w, wi) in widthRows.rows.value"
              :key="`w${wi}`"
              data-table-aux
              aria-hidden="true"
              class="border-0"
              style="visibility: hidden"
            >
              <TableCell data-width-col="index" class="font-mono text-[10px] text-muted-foreground/60 pl-4" :style="WIDTH_CELL_STYLE">
                {{ w.index }}
              </TableCell>
              <TableCell data-width-col="name" class="font-medium text-xs" :style="WIDTH_CELL_STYLE">
                {{ w.name }}
              </TableCell>
              <TableCell data-width-col="manufacturer" class="text-xs text-muted-foreground" :style="WIDTH_CELL_STYLE">
                {{ w.manufacturer }}
              </TableCell>
              <TableCell data-width-col="fixtureType" class="text-xs text-muted-foreground/80" :style="WIDTH_CELL_STYLE">
                {{ w.fixtureType }}
              </TableCell>
              <TableCell data-width-col="universe" class="text-center text-xs font-mono" :style="WIDTH_CELL_STYLE">
                {{ w.universe }}
              </TableCell>
              <TableCell data-width-col="localAddress" class="text-center text-xs font-mono" :style="WIDTH_CELL_STYLE">
                {{ w.localAddress }}
              </TableCell>
              <TableCell data-width-col="channels" class="text-right text-xs font-mono text-muted-foreground pr-6" :style="WIDTH_CELL_STYLE">
                {{ w.channels }}
              </TableCell>
            </tr>
          </template>

          <!-- Spacer for the rows above the rendered window -->
          <tr
            v-if="windowed.start.value > 0"
            data-table-aux
            aria-hidden="true"
            class="border-b"
            :class="topSpacerBorder"
          >
            <td colspan="7" class="p-0">
              <div :style="{ height: `${windowed.topSpacer()}px` }" />
            </td>
          </tr>

          <TableRow
            v-for="(fixture, i) in windowFixtures"
            :key="fixture.id"
            class="cursor-pointer transition-colors border-border/40"
            :class="[
              isSelected(fixture.id)
                ? 'bg-amber-400/15 border-amber-500/40 hover:bg-amber-400/20 shadow-[inset_2px_0_0_rgb(251,191,36)]'
                : 'hover:bg-muted/50'
            ]"
            @click="toggleSelection(fixture.id, $event)"
          >
            <TableCell class="font-mono text-[10px] text-muted-foreground/60 pl-4">
              #{{ windowed.start.value + i + 1 }}
            </TableCell>
            <TableCell class="font-medium text-xs">
              {{ fixture.name }}
            </TableCell>
            <TableCell class="text-xs text-muted-foreground">
              {{ fixture.manufacturer || 'Generic' }}
            </TableCell>
            <TableCell class="text-xs text-muted-foreground/80">
              {{ fixture.fixtureType || 'Standard' }}
            </TableCell>
            <TableCell class="text-center text-xs font-mono">
              {{ fixture.universe }}
            </TableCell>
            <TableCell class="text-center text-xs font-mono">
              {{ fixture.localAddress }}
            </TableCell>
            <TableCell class="text-right text-xs font-mono text-muted-foreground pr-6">
              {{ fixture.channels.length }}ch
            </TableCell>
          </TableRow>

          <!-- Spacer for the rows below the rendered window -->
          <tr
            v-if="windowed.end.value < sortedFixtures.length"
            data-table-aux
            aria-hidden="true"
            class="border-b border-border/40"
          >
            <td colspan="7" class="p-0">
              <div :style="{ height: `${windowed.bottomSpacer()}px` }" />
            </td>
          </tr>

          <TableRow v-if="sortedFixtures.length === 0">
            <TableCell colspan="7" class="h-32 text-center text-muted-foreground/40 text-xs mt-10">
              No fixtures patched yet.
            </TableCell>
          </TableRow>
        </TableBody>
      </Table>
    </ScrollArea>
  </div>
</template>

<style scoped>
/* Ensure the sticky header stays on top during scroll */
:deep(thead) {
  position: sticky;
  top: 0;
  z-index: 10;
  background-color: hsl(var(--background));
}

/* Row selection styles */
.bg-amber-400\/15 {
  background-color: rgba(251, 191, 36, 0.12);
}
</style>

<script setup lang="ts">
import { computed, ref, shallowRef, watch, watchEffect, onUnmounted, onMounted, nextTick } from 'vue';
import { useEngineStore } from '~/stores/engine-store';
import { useHistory } from '~/components/engine/composables/use-history';
import { UpdateDmxCommand } from '~/components/engine/commands/update-dmx-command';
import { requestFixtureChanges } from '~/utils/extensions/fixture-change-guard';
import { patchStateAt, patchStateOf } from '~/utils/extensions/fixture-patch-state';
import type { Fixture } from '~/utils/engine/core/fixture';
import { FixtureListIndex } from '~/utils/engine/fixture-list-index';
import {
  CELL_W,
  CELL_H,
  CELLS,
  buildUniverseCells,
  dragTargetLocal,
  gridUniverses,
  groupFixturesByUniverse,
  hasPatchConflict,
  type CellData,
} from './address-grid-cells';
import {
  buildGridItems,
  nearestScrollTop,
  renderedRowRange,
  type RowGeometry,
} from './address-grid-window';

const DRAG_THRESHOLD = 3; // px — movement below this counts as click, not drag

/**
 * Raw-mode address grid: one strip of 512 channel cells per universe,
 * fixtures dragged to new addresses (through the history, so fixture change
 * guards and the RDM patch sync see a normal user change). Overlapping
 * channels are marked red.
 *
 * Windowed: only the universe rows in/near the viewport (plus the row of a
 * running drag) are in the DOM; the others are replaced by spacers of exactly
 * their height (`address-grid-window.ts`), so scroll height and positions are
 * those of the full list. Cells are built per rendered universe from a
 * fixtures-by-universe index (`address-grid-cells.ts`).
 *
 * Embedded (extension API 1.12, `useHostView('addressGrid')`, e.g. the RDM
 * setup dialog): `universes` limits the strips, and with `selectedIds` the
 * selection is the caller's — clicks emit `select` instead of changing the
 * editor's selection.
 */
const props = defineProps<{
  active?: boolean;
  /** Only these universes (embedded); default every universe with fixtures. */
  universes?: readonly number[];
  /** Caller-owned selection (embedded); default the editor's selection. */
  selectedIds?: ReadonlySet<string | number>;
}>();

const engineStore = useEngineStore();
const history = useHistory();

const emit = defineEmits<{
  (e: 'update:visibleUniverse', universe: number): void;
  /** A fixture was clicked while the selection is caller-owned (`selectedIds`). */
  (e: 'select', id: string | number): void;
}>();

/** The selection shown: the caller's (embedded) or the editor's. */
const selection = computed<ReadonlySet<string | number>>(() => props.selectedIds ?? engineStore.selectedIds);
/** Embedded: clicks are reported, the editor's selection stays untouched. */
const ownsSelection = computed(() => props.selectedIds === undefined);

// ─── Universes ────────────────────────────────────────────────────────────────
/** Fixtures by start universe, rebuilt only when the list or a fixture's universe changed. */
const universeIndex0 = new FixtureListIndex<Fixture, Map<number, Fixture[]>>(groupFixturesByUniverse, f => f.universe);
/** Model changes since the last index lookup (store change feed). */
const modelChanges = engineStore.subscribeModelChanges();
/**
 * Fixtures by start universe. A new Map per scene change as before (its
 * readers, e.g. the cell memo, refresh per change), copied from the index
 * instead of a pass over the scene.
 */
const fixturesByUniverse = computed(() => {
  const list = engineStore.flatFixtures;
  return new Map(universeIndex0.get(list, engineStore.fixtureListVersion(), modelChanges.take()));
});
const usedUniverses = computed(() => gridUniverses(fixturesByUniverse.value, props.universes));
/** Universe → row index. */
const universeIndex = computed(() => new Map(usedUniverses.value.map((u, i) => [u, i])));

// ─── Geometry (measured) ──────────────────────────────────────────────────────
/** Cells per strip row; every strip has the same width, so one value for all. */
const cellsPerRow = ref(32);
/** Measured height of one universe row (0 = not measured yet). */
const measuredRowHeight = ref(0);
/** Flex gap / top padding of the row list (read from the DOM on mount). */
const listGap = ref(8);
const listPadTop = ref(8);
/** Scroll position and viewport height of the scroll container. */
const scrollTop = ref(0);
const viewportHeight = ref(0);

const geometry = computed<RowGeometry>(() => ({
  padTop: listPadTop.value,
  gap: listGap.value,
  rowHeight: measuredRowHeight.value || Math.ceil(CELLS / cellsPerRow.value) * CELL_H,
}));

// ─── Drag state (declared early: the window pins the dragged row) ───────────
const dragFixture = shallowRef<Fixture | null>(null);
const dragUniverse = ref(0);
const dragPreviewLocal = ref(0);
const dragPixelOffsetX = ref(0);
const dragPixelOffsetY = ref(0);
// Click-vs-drag detection
const pointerDownPos = ref<{ x: number; y: number } | null>(null);
const didDrag = ref(false);

// ─── Window ───────────────────────────────────────────────────────────────────
/** Row indices in the DOM: all rows of a small grid, else viewport ± one viewport height, plus the dragged universe. */
const renderedIndices = computed<number[]>((prev) => {
  const count = usedUniverses.value.length;
  const [first, last] = renderedRowRange(count, geometry.value, scrollTop.value, viewportHeight.value, viewportHeight.value);
  const next: number[] = [];
  for (let i = first; i <= last; i++) next.push(i);
  // Keep the strip of a running drag mounted (it holds the pointer capture).
  const pinned = dragFixture.value ? universeIndex.value.get(dragUniverse.value) : undefined;
  if (pinned !== undefined && (pinned < first || pinned > last)) {
    next.push(pinned);
    next.sort((a, b) => a - b);
  }
  // Same rows → same array, so scrolling within the window does not re-render.
  if (prev && prev.length === next.length && prev.every((v, i) => v === next[i])) return prev;
  return next;
});

const gridItems = computed(() => buildGridItems(usedUniverses.value, renderedIndices.value, geometry.value));

// ─── Static cell structure (no live values — only rebuilds when fixtures or layout change) ──
let cellMemo = new Map<number, CellData[]>();
let memoSource: Map<number, Fixture[]> | null = null;
let memoPerRow = 0;

/** Cells of the rendered universes; rows kept from the last run are reused while fixtures and layout are unchanged. */
const renderedCells = computed(() => {
  const byUniverse = fixturesByUniverse.value;
  const perRow = cellsPerRow.value;
  const reuse = byUniverse === memoSource && perRow === memoPerRow;
  const next = new Map<number, CellData[]>();
  for (const item of gridItems.value) {
    if (item.kind !== 'row') continue;
    const u = item.universe;
    next.set(u, (reuse ? cellMemo.get(u) : undefined) ?? buildUniverseCells(byUniverse.get(u) ?? [], u, perRow));
  }
  cellMemo = next;
  memoSource = byUniverse;
  memoPerRow = perRow;
  return next;
});

// ─── DOM refs + observers ─────────────────────────────────────────────────────
const gridContainerRef = ref<HTMLElement | null>(null);
const scrollContainerRef = ref<HTMLElement | null>(null);
const listRef = ref<HTMLElement | null>(null);
const stripRefs = new Map<number, HTMLElement>();
const universeRowRefs = new Map<number, HTMLElement>();
/** Stable ref callbacks per universe (a new function per render would re-run them every render). */
const rowRefFns = new Map<number, (el: unknown) => void>();
const stripRefFns = new Map<number, (el: unknown) => void>();

/** Strip width → cells per row. */
const stripObserver = typeof ResizeObserver !== 'undefined'
  ? new ResizeObserver(entries => entries.forEach(e => measureStrip(e.target as HTMLElement)))
  : null;
/** Row height (uniform; any row will do). */
const rowObserver = typeof ResizeObserver !== 'undefined'
  ? new ResizeObserver((entries) => {
    for (const e of entries) {
      const h = (e.target as HTMLElement).getBoundingClientRect().height;
      // Hidden (v-show) → 0: keep the last real measurement.
      if (h > 0 && h !== measuredRowHeight.value) measuredRowHeight.value = h;
    }
  })
  : null;
/** Viewport size of the scroll container. */
const viewportObserver = typeof ResizeObserver !== 'undefined'
  ? new ResizeObserver(() => measureViewport())
  : null;
/** Visible-universe tracking (created on mount; root = scroll container). */
let visibilityObserver: IntersectionObserver | null = null;

function measureStrip(el: HTMLElement) {
  const n = Math.max(1, Math.floor(el.offsetWidth / CELL_W));
  if (cellsPerRow.value !== n) cellsPerRow.value = n;
}

function measureViewport() {
  const sc = scrollContainerRef.value;
  if (!sc) return;
  viewportHeight.value = sc.clientHeight;
  scrollTop.value = sc.scrollTop;
  const list = listRef.value;
  if (list) {
    const style = getComputedStyle(list);
    listGap.value = parseFloat(style.rowGap) || 0;
    listPadTop.value = parseFloat(style.paddingTop) || 0;
  }
}

function onScroll() {
  const sc = scrollContainerRef.value;
  if (sc) scrollTop.value = sc.scrollTop;
}

function stripRef(universe: number) {
  let fn = stripRefFns.get(universe);
  if (!fn) {
    fn = (el: unknown) => setStripRef(universe, el as HTMLElement | null);
    stripRefFns.set(universe, fn);
  }
  return fn;
}

function setStripRef(universe: number, el: HTMLElement | null) {
  const old = stripRefs.get(universe);
  if (old === el) return;
  if (old) stripObserver?.unobserve(old);
  if (!el) { stripRefs.delete(universe); return; }
  stripRefs.set(universe, el);
  stripObserver?.observe(el);
  measureStrip(el);
}

function rowRef(universe: number) {
  let fn = rowRefFns.get(universe);
  if (!fn) {
    fn = (el: unknown) => setUniverseRowRef(universe, el as HTMLElement | null);
    rowRefFns.set(universe, fn);
  }
  return fn;
}

function setUniverseRowRef(universe: number, el: HTMLElement | null) {
  const old = universeRowRefs.get(universe);
  if (old === el) return;
  if (old) {
    visibilityObserver?.unobserve(old);
    rowObserver?.unobserve(old);
  }
  if (!el) {
    // Row left the window: it is neither visible nor has labels any more.
    universeRowRefs.delete(universe);
    visibleUniverses.value.delete(universe);
    delete cachedLabels[universe];
    return;
  }
  universeRowRefs.set(universe, el);
  visibilityObserver?.observe(el);
  rowObserver?.observe(el);
}

onMounted(() => {
  const sc = scrollContainerRef.value;
  if (sc) {
    sc.addEventListener('scroll', onScroll, { passive: true });
    viewportObserver?.observe(sc);
  }
  measureViewport();
  nextTick(setupVisibilityTracking);
});
onUnmounted(() => {
  modelChanges.close();
  scrollContainerRef.value?.removeEventListener('scroll', onScroll);
  stripObserver?.disconnect();
  rowObserver?.disconnect();
  viewportObserver?.disconnect();
  visibilityObserver?.disconnect();
});

// ─── Direct DOM Updates for Performance ──────────────────────────────────────
const cachedLabels: Record<number, { el: HTMLElement; idx: number }[]> = {};
const visibleUniverses = ref(new Set<number>());

/** Writes the current output values into one label list. */
function fillLabels(list: { el: HTMLElement; idx: number }[], buf: Uint8Array) {
  for (const { el, idx } of list) {
    if (idx < buf.length) {
      const text = String(buf[idx]!);
      if (el.textContent !== text) el.textContent = text;
    }
  }
}

// Update any visible DMX value labels directly on buffer change (bounded by the visible rows)
watchEffect(() => {
  engineStore.bufferRevision; // schedule trigger
  const buf = engineStore.getOutputBuffer();
  if (!buf || buf.length === 0) return;

  for (const u of visibleUniverses.value) {
    const list = cachedLabels[u];
    if (list) fillLabels(list, buf);
  }
});

// Re-cache labels of the rendered rows after their cells changed (fixtures
// moved, rows entering the window); new labels get the current values at once.
watch(renderedCells, () => {
  const container = gridContainerRef.value;
  if (!container) return;
  const buf = engineStore.getOutputBuffer();
  for (const u of renderedCells.value.keys()) {
    const nodes = container.querySelectorAll<HTMLElement>(`[data-universe-labels="${u}"] [data-buf-idx]`);
    const list = Array.from(nodes, el => ({ el, idx: parseInt(el.dataset.bufIdx!, 10) }));
    cachedLabels[u] = list;
    if (buf && buf.length > 0) fillLabels(list, buf);
  }
}, { immediate: true, flush: 'post' });

// ─── Drag ─────────────────────────────────────────────────────────────────────

function onCellPointerDown(e: PointerEvent, fixture: Fixture, universe: number) {
  e.preventDefault();
  pointerDownPos.value = { x: e.clientX, y: e.clientY };
  didDrag.value = false;

  const el = stripRefs.get(universe);
  if (!el) return;
  const rect = el.getBoundingClientRect();
  const perRow = cellsPerRow.value;
  const fixtureIdx = fixture.localAddress - 1;
  const fixtureRow = Math.floor(fixtureIdx / perRow);
  const fixtureCol = fixtureIdx % perRow;
  const fixturePxX = fixtureCol * CELL_W;
  const fixturePxY = fixtureRow * CELL_H;
  dragPixelOffsetX.value = (e.clientX - rect.left) - fixturePxX;
  dragPixelOffsetY.value = (e.clientY - rect.top) - fixturePxY;

  dragFixture.value = fixture;
  dragUniverse.value = universe;
  dragPreviewLocal.value = fixture.localAddress;
  (e.currentTarget as Element).setPointerCapture(e.pointerId);
}

function onStripPointerMove(e: PointerEvent, universe: number) {
  if (!dragFixture.value || dragUniverse.value !== universe) return;
  // Detect if we've exceeded drag threshold
  if (!didDrag.value && pointerDownPos.value) {
    const dx = e.clientX - pointerDownPos.value.x;
    const dy = e.clientY - pointerDownPos.value.y;
    if (Math.abs(dx) > DRAG_THRESHOLD || Math.abs(dy) > DRAG_THRESHOLD) {
      didDrag.value = true;
    } else {
      return; // Don't move yet — still might be a click
    }
  }
  const el = stripRefs.get(universe);
  if (!el) return;
  const rect = el.getBoundingClientRect();
  dragPreviewLocal.value = dragTargetLocal(
    e.clientX - rect.left - dragPixelOffsetX.value,
    e.clientY - rect.top - dragPixelOffsetY.value,
    cellsPerRow.value,
    dragFixture.value.channels.length,
  );
}

function onStripPointerUp(e: PointerEvent, universe: number) {
  if (!dragFixture.value || dragUniverse.value !== universe) {
    // Click on empty cell — clear selection (the editor's only)
    if (ownsSelection.value && !didDrag.value && !(e.shiftKey || e.metaKey || e.ctrlKey)) {
      engineStore.selectedIds = new Set();
    }
    return;
  }
  const fixture = dragFixture.value;

  if (!didDrag.value) {
    // This was a click, not a drag — handle selection
    dragFixture.value = null;
    if (!ownsSelection.value) {
      emit('select', fixture.id);
      return;
    }
    const multiple = e.shiftKey || e.metaKey || e.ctrlKey;
    if (multiple) {
      const next = new Set(engineStore.selectedIds);
      next.has(fixture.id) ? next.delete(fixture.id) : next.add(fixture.id);
      engineStore.selectedIds = next;
    } else {
      engineStore.selectedIds = new Set([fixture.id]);
    }
    return;
  }

  // This was a drag — handle address change
  const oldAddr = fixture.startAddress;
  const newAddr = (fixture.universe - 1) * 512 + dragPreviewLocal.value;
  const conflict = ghostIsConflict.value;
  dragFixture.value = null;
  if (newAddr !== oldAddr && !conflict) {
    // Fixture change guards (plan M4.5) may confirm or deny the move.
    void requestFixtureChanges([{
      fixtureId: fixture.id,
      before: patchStateOf(fixture),
      after: patchStateAt(newAddr, fixture.channels.length, fixture.source?.modeIndex),
    }]).then((allowed) => {
      if (allowed && fixture.startAddress === oldAddr) history.execute(new UpdateDmxCommand(fixture, oldAddr, newAddr));
    });
  }
}

function isGhostCell(cell: CellData, universe: number): boolean {
  if (!dragFixture.value || !didDrag.value || dragUniverse.value !== universe) return false;
  return cell.localAddr >= dragPreviewLocal.value &&
    cell.localAddr < dragPreviewLocal.value + dragFixture.value.channels.length;
}

const ghostIsConflict = computed(() => {
  if (!dragFixture.value) return false;
  return hasPatchConflict(
    fixturesByUniverse.value.get(dragUniverse.value) ?? [],
    dragPreviewLocal.value,
    dragFixture.value.channels.length,
    dragFixture.value.id,
  );
});

// ─── Visible universe tracking via IntersectionObserver ──────────────────────
function setupVisibilityTracking() {
  const container = scrollContainerRef.value;
  if (!container) return;
  visibilityObserver?.disconnect();

  visibilityObserver = new IntersectionObserver(
    (entries) => {
      // Report in row order (as when every row was observed from the start,
      // in list order) — rows here are observed in mount order instead.
      const index = universeIndex.value;
      const rowOf = (entry: IntersectionObserverEntry) =>
        index.get(Number((entry.target as HTMLElement).dataset.universe)) ?? -1;
      const ordered = entries.length > 1 ? [...entries].sort((a, b) => rowOf(a) - rowOf(b)) : entries;
      for (const entry of ordered) {
        const u = Number((entry.target as HTMLElement).dataset.universe);
        if (!u) continue;
        // A row that already left the window reports nothing any more.
        if (universeRowRefs.get(u) !== entry.target) continue;
        if (entry.isIntersecting) {
          visibleUniverses.value.add(u);
          emit('update:visibleUniverse', u);
        } else {
          visibleUniverses.value.delete(u);
        }
      }
    },
    { root: container, threshold: 0.1 }
  );
  // Rows mounted later are observed in their ref callback.
  for (const el of universeRowRefs.values()) visibilityObserver.observe(el);
}

/** Scrolls a universe's row into view ('nearest', smooth) — also when it is outside the window. */
function scrollToUniverse(universe: number) {
  const el = universeRowRefs.get(universe);
  if (el) {
    el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    return;
  }
  const index = universeIndex.value.get(universe);
  const sc = scrollContainerRef.value;
  if (index === undefined || !sc) return;
  const top = nearestScrollTop(index, geometry.value, sc.scrollTop, sc.clientHeight);
  if (top !== null) sc.scrollTo({ top, behavior: 'smooth' });
}

defineExpose({ scrollToUniverse });
</script>

<template>
  <div ref="gridContainerRef" class="flex-1 min-h-0 min-w-0 border-b border-border/40 bg-background flex flex-col">
    <div ref="scrollContainerRef" class="flex-1 overflow-y-auto min-h-0">
      <div ref="listRef" class="p-2 flex flex-col gap-2">
        <template v-for="item in gridItems" :key="item.key">
        <!-- Rows outside the window: one spacer of exactly their height -->
        <div v-if="item.kind === 'spacer'" aria-hidden="true" :style="{ height: item.height + 'px' }" />
        <div
          v-else
          :ref="rowRef(item.universe)"
          :data-universe="item.universe"
          class="flex gap-1.5 items-start"
        >
          <!-- Universe Label -->
          <div class="text-[10px] font-bold text-muted-foreground/50 w-5 shrink-0 pt-1 text-right select-none">
            U{{ item.universe }}
          </div>

          <!-- Universe Strip -->
          <div
            :ref="stripRef(item.universe)"
            :data-universe-labels="item.universe"
            class="flex flex-wrap flex-1"
            @pointermove="onStripPointerMove($event, item.universe)"
            @pointerup="onStripPointerUp($event, item.universe)"
            @pointercancel="onStripPointerUp($event, item.universe)"
          >
            <div
              v-for="cell in renderedCells.get(item.universe)"
              :key="cell.localAddr"
              class="relative shrink-0 overflow-visible"
              :class="cell.fixture ? 'cursor-grab' : ''"
              :style="{ width: CELL_W + 'px', height: CELL_H + 'px' }"
              :title="cell.fixture ? `${cell.fixture.name} — Ch ${cell.localAddr}` : `Ch ${cell.localAddr}`"
              @pointerdown="cell.fixture ? onCellPointerDown($event, cell.fixture, item.universe) : undefined"
            >
              <!-- Original Fixture Content (dimmed when dragging) -->
              <div
                class="absolute inset-0 z-0 transition-opacity"
                :class="dragFixture?.id === cell.fixture?.id && didDrag ? 'opacity-30' : 'opacity-100'"
              >
                <!-- Fixture background -->
                <div
                  v-if="cell.fixture"
                  class="absolute z-0"
                  :class="[
                    cell.isFirstInFixture ? 'left-px rounded-l-sm' : 'left-0',
                    cell.isLastInFixture ? 'right-px rounded-r-sm' : 'right-0',
                  ]"
                  :style="{
                    top: '1px',
                    bottom: '1px',
                    background: selection.has(cell.fixture.id)
                      ? 'rgba(251, 191, 36, 0.25)'
                      : '#2a2a2a',
                  }"
                />

                <!-- Selection border -->
                <div
                  v-if="cell.fixture && selection.has(cell.fixture.id)"
                  class="absolute z-10 pointer-events-none"
                  :class="[
                    cell.isFirstInFixture ? 'rounded-l-sm' : '',
                    cell.isLastInFixture ? 'rounded-r-sm' : '',
                  ]"
                  :style="{
                    top: '1px',
                    bottom: '1px',
                    left: '0',
                    right: '0',
                    borderTop: '1px solid rgb(251 191 36)',
                    borderBottom: '1px solid rgb(251 191 36)',
                    borderLeft: cell.isFirstInFixture ? '1px solid rgb(251 191 36)' : 'none',
                    borderRight: cell.isLastInFixture ? '1px solid rgb(251 191 36)' : 'none',
                  }"
                />

                <!-- Empty cell markers -->
                <template v-if="!cell.fixture">
                  <div class="absolute inset-0 border border-border/10" />
                  <span class="absolute top-0 left-0 px-1 pt-[3px] text-[7px] text-muted-foreground/30 leading-tight pointer-events-none select-none tabular-nums">
                    {{ cell.localAddr }}
                  </span>
                  <span
                    class="absolute left-0 right-0 text-center text-[7px] text-muted-foreground/20 leading-none pointer-events-none z-10 tabular-nums"
                    style="bottom: 4px"
                    :data-buf-idx="cell.bufIdx"
                  />
                </template>

                <!-- Fixture Name Label -->
                <div
                  v-if="cell.isLabelCell && cell.fixture"
                  class="absolute top-0 left-0 flex flex-col justify-start px-1 pointer-events-none z-10"
                  :style="{ width: cell.labelSpan * CELL_W + 'px', paddingTop: '3px' }"
                >
                  <span class="text-[8px] font-semibold text-white/90 leading-tight truncate">
                    {{ cell.fixture.name }}
                    <span v-if="cell.isFirstInFixture" class="font-normal text-white/50">
                      · {{ cell.fixture.fixtureType || cell.fixture.channels.length + 'ch' }} · {{ cell.fixture.localAddress }}
                    </span>
                  </span>
                </div>

                <!-- DMX Value Label -->
                <span
                  v-if="cell.fixture"
                  class="absolute left-0 right-0 text-center text-[7px] text-white/40 leading-none pointer-events-none z-10 tabular-nums"
                  style="bottom: 4px"
                  :data-buf-idx="cell.bufIdx"
                />
              </div>

              <!-- Overlapping channels -->
              <div
                v-if="cell.overlap"
                class="absolute inset-x-0 z-20 pointer-events-none border-y border-destructive bg-destructive/40"
                style="top: 1px; bottom: 1px"
                data-grid-overlap
              />
              <!-- Drag Ghost Overlay (NOT dimmed) -->
              <div
                v-if="isGhostCell(cell, item.universe)"
                class="absolute inset-0 z-30 rounded-sm"
                :class="ghostIsConflict ? 'bg-red-500/60' : 'bg-primary/60'"
              >
                <!-- Address Label (fully opaque, shadow) -->
                <div
                  v-if="cell.localAddr === dragPreviewLocal"
                  class="absolute -top-5 left-0 px-1 py-0.5 rounded shadow-[0_2px_8px_rgba(0,0,0,0.5)] text-[10px] font-bold z-50 whitespace-nowrap pointer-events-none border border-black/20"
                  :class="ghostIsConflict ? 'bg-red-600 text-white' : 'bg-primary text-primary-foreground'"
                >
                  {{ cell.localAddr }}
                </div>
              </div>
            </div>
          </div>
        </div>
        </template>
      </div>
    </div>
  </div>
</template>

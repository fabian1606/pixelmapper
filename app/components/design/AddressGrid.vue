<script setup lang="ts">
import { computed, ref, shallowRef, watchEffect, onUnmounted, onMounted, nextTick } from 'vue';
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
  JUMP_SETTLE_MS,
  buildGridItems,
  isJump,
  nearestScrollTop,
  renderedRowRangeAsym,
  type RowGeometry,
} from './address-grid-window';
import { AddressGridStrip, type StripState, type ValueLabel } from './address-grid-strip';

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
 * fixtures-by-universe index (`address-grid-cells.ts`). The cells of a strip
 * are no vnodes: one post-flush effect hands cells and live state (selection,
 * drag) to a DOM renderer per strip (`address-grid-strip.ts`), which patches
 * only the cells that changed; pointerdown is delegated to the strip.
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
/**
 * Overscan stage of the window: 2 = settled (one viewport above and below),
 * 0 right after a jump (just the visible rows), 1 while the overscan grows
 * back (below only). See `JUMP_SETTLE_MS`.
 */
const settleStage = ref(2);
let settleTimer: ReturnType<typeof setTimeout> | undefined;
let settleFrame = 0;

/** Contiguous rendered range [first, last] (without the pinned drag row). */
const renderedRange = computed<[number, number]>(() => {
  const h = viewportHeight.value;
  const stage = settleStage.value;
  return renderedRowRangeAsym(usedUniverses.value.length, geometry.value, scrollTop.value, h, stage >= 2 ? h : 0, stage >= 1 ? h : 0);
});

/**
 * Starts / restarts the jump mode. The overscan follows `JUMP_SETTLE_MS`
 * after the frame of the last jump was rendered (counted from the next
 * animation frame, so a slow jump does not run straight into it), one side
 * per task.
 */
function startJump() {
  settleStage.value = 0;
  cancelSettle();
  settleFrame = requestAnimationFrame(() => {
    settleFrame = 0;
    settleTimer = setTimeout(() => {
      settleStage.value = 1;
      // The other side after this one was rendered.
      settleFrame = requestAnimationFrame(() => {
        settleFrame = 0;
        settleTimer = setTimeout(() => { settleStage.value = 2; }, 0);
      });
    }, JUMP_SETTLE_MS);
  });
}

/** Drops a pending settle step. */
function cancelSettle() {
  cancelAnimationFrame(settleFrame);
  settleFrame = 0;
  clearTimeout(settleTimer);
}

/** Sets the scroll position / viewport height; a position whose visible rows are not rendered is a jump. */
function setScrollState(top: number, height: number) {
  if (isJump(usedUniverses.value.length, geometry.value, top, height, renderedRange.value)) startJump();
  viewportHeight.value = height;
  scrollTop.value = top;
}

/** Row indices in the DOM: all rows of a small grid, else viewport ± one viewport height (settled, see `settleStage`), plus the dragged universe. */
const renderedIndices = computed<number[]>((prev) => {
  const [first, last] = renderedRange.value;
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
/** Cell renderer per mounted strip (plain objects, outside reactivity). */
const strips = new Map<number, AddressGridStrip>();
/** Bumped when a strip element is attached, so the cell effect fills it. */
const stripsVersion = ref(0);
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
      // The observed border box (rows have no transform, so it equals the
      // bounding rect's height) — reading the rect would force a layout when
      // an earlier observer callback already changed the DOM.
      const h = e.borderBoxSize?.[0]?.blockSize ?? (e.target as HTMLElement).getBoundingClientRect().height;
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

/**
 * A strip width was measured. Until then the cell effect measures one strip
 * itself and builds no cells: a grid mounted hidden (`v-show`, the Raw view
 * is mounted with the editor) would build them for a guessed width and
 * rebuild them all when it is shown.
 */
const stripWidthKnown = ref(false);

/**
 * Strip width → cells per row. A width of 0 (strip not in the document yet,
 * or the grid hidden by `v-show`) is no measurement: it would wrap every
 * strip to one cell per row (512 rows high) and rebuild all mounted cells
 * twice per newly mounted row, so the last real value is kept.
 */
function measureStrip(el: HTMLElement) {
  const width = el.offsetWidth;
  if (width <= 0) return;
  stripWidthKnown.value = true;
  const n = Math.max(1, Math.floor(width / CELL_W));
  if (cellsPerRow.value !== n) cellsPerRow.value = n;
}

function measureViewport() {
  const sc = scrollContainerRef.value;
  if (!sc) return;
  setScrollState(sc.scrollTop, sc.clientHeight);
  const list = listRef.value;
  if (list) {
    const style = getComputedStyle(list);
    listGap.value = parseFloat(style.rowGap) || 0;
    listPadTop.value = parseFloat(style.paddingTop) || 0;
  }
}

function onScroll() {
  const sc = scrollContainerRef.value;
  if (sc) setScrollState(sc.scrollTop, viewportHeight.value);
  // A running programmatic scroll is still on its way.
  if (programmaticScroll) armProgrammaticScrollEnd();
}

// ─── Programmatic scrolls ────────────────────────────────────────────────────
// `scrollToUniverse` scrolls smoothly, passing other rows on the way. Their
// "visible" reports are held back until the scroll ends: the universe
// inspector's dropdown follows these reports, so an intermediate row would
// replace the universe the user just chose (and re-target the scroll to it).

/** True while a `scrollToUniverse` scroll runs. */
let programmaticScroll = false;
let programmaticScrollTimer: ReturnType<typeof setTimeout> | undefined;
/** A smooth scroll that produced no scroll event for this long has ended (or never started: target already in view). */
const PROGRAMMATIC_SCROLL_IDLE_MS = 200;

function armProgrammaticScrollEnd() {
  clearTimeout(programmaticScrollTimer);
  programmaticScrollTimer = setTimeout(endProgrammaticScroll, PROGRAMMATIC_SCROLL_IDLE_MS);
}

function beginProgrammaticScroll() {
  programmaticScroll = true;
  armProgrammaticScrollEnd();
}

/** The scroll arrived, or the user took over (wheel / touch / pointer / key): reports flow again. */
function endProgrammaticScroll() {
  programmaticScroll = false;
  clearTimeout(programmaticScrollTimer);
}

/** Events with which the user takes over a running programmatic scroll. */
const USER_SCROLL_EVENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;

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
  if (!el) {
    stripRefs.delete(universe);
    strips.delete(universe);
    return;
  }
  stripRefs.set(universe, el);
  // A new strip element gets its own cell renderer (filled by the cell effect).
  strips.set(universe, new AddressGridStrip(el));
  stripsVersion.value++;
  // The observer reports the initial width once the strip is laid out. A
  // strip mounted with its row is not in the document yet (no width), and
  // reading its size would only force a style / layout pass.
  stripObserver?.observe(el);
  if (el.isConnected) measureStrip(el);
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
    for (const type of USER_SCROLL_EVENTS) sc.addEventListener(type, endProgrammaticScroll, { passive: true });
    if ('onscrollend' in sc) sc.addEventListener('scrollend', endProgrammaticScroll, { passive: true });
    viewportObserver?.observe(sc);
  }
  measureViewport();
  nextTick(setupVisibilityTracking);
});
onUnmounted(() => {
  modelChanges.close();
  cancelSettle();
  const sc = scrollContainerRef.value;
  sc?.removeEventListener('scroll', onScroll);
  for (const type of USER_SCROLL_EVENTS) sc?.removeEventListener(type, endProgrammaticScroll);
  sc?.removeEventListener('scrollend', endProgrammaticScroll);
  endProgrammaticScroll();
  stripObserver?.disconnect();
  rowObserver?.disconnect();
  viewportObserver?.disconnect();
  visibilityObserver?.disconnect();
});

// ─── Direct DOM Updates for Performance ──────────────────────────────────────
const cachedLabels: Record<number, ValueLabel[]> = {};
const visibleUniverses = ref(new Set<number>());

/** Writes the current output values into one label list. */
function fillLabels(list: ValueLabel[], buf: Uint8Array) {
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

/** Cells map of the last cell-effect run (a new map = rows/fixtures/layout changed). */
let lastRenderedCells: Map<number, CellData[]> | null = null;
/** `stripsVersion` of the last fallback width measurement (see the cell effect). */
let fallbackMeasureVersion = -1;

// Cell effect: the one reactive dependency set of all strips. Brings every
// mounted strip to its cells and the live state (selection, drag); the
// renderers patch only cells that changed. After the cells changed (fixtures
// moved, rows entering the window) the labels of all rendered rows are
// re-cached and get the current values at once, as before.
watchEffect(() => {
  const version = stripsVersion.value;
  // No width measured yet (no observer report, strips mounted outside the
  // document): measure the first strip once per batch of new strips.
  if (!stripWidthKnown.value && version !== fallbackMeasureVersion) {
    fallbackMeasureVersion = version;
    const first = strips.values().next().value;
    if (first) measureStrip(first.el);
  }
  if (!stripWidthKnown.value) return;
  const cellsByUniverse = renderedCells.value;
  const fixture = dragFixture.value;
  const dragging = didDrag.value;
  const state: StripState = {
    selection: selection.value,
    didDrag: dragging,
    dragId: fixture?.id,
    ghost: fixture && dragging
      ? { universe: dragUniverse.value, start: dragPreviewLocal.value, count: fixture.channels.length, conflict: ghostIsConflict.value }
      : null,
  };
  const refill = cellsByUniverse !== lastRenderedCells;
  lastRenderedCells = cellsByUniverse;
  const buf = engineStore.getOutputBuffer();
  for (const [u, strip] of strips) {
    const cells = cellsByUniverse.get(u);
    if (!cells) continue;
    const labelsChanged = strip.update(cells, u, state);
    if (!labelsChanged && !refill) continue;
    cachedLabels[u] = strip.labels;
    if (buf && buf.length > 0) fillLabels(strip.labels, buf);
  }
}, { flush: 'post' });

// ─── Drag ─────────────────────────────────────────────────────────────────────

/** Pointerdown on a strip, delegated to the cell under the pointer (fixture cells only, as the former per-cell handler). */
function onStripPointerDown(e: PointerEvent, universe: number) {
  const strip = strips.get(universe);
  if (!strip) return;
  const index = strip.cellIndexOf(e.target);
  const fixture = index >= 0 ? strip.cellAt(index)?.fixture : null;
  if (fixture) onCellPointerDown(e, fixture as Fixture, universe, strip.cellElement(index)!);
}

function onCellPointerDown(e: PointerEvent, fixture: Fixture, universe: number, cellEl: Element) {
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
  // The cell holds the capture, as with the former per-cell listener.
  cellEl.setPointerCapture(e.pointerId);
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
          // Rows passed by a programmatic scroll are not reported (see above).
          if (!programmaticScroll) emit('update:visibleUniverse', u);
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

/** Scrolls a universe's row into view ('nearest', smooth) — also when it is outside the window. Rows passed on the way are not reported as visible. */
function scrollToUniverse(universe: number) {
  const el = universeRowRefs.get(universe);
  beginProgrammaticScroll();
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

          <!-- Universe Strip: its 512 cells are rendered by AddressGridStrip (no vnodes) -->
          <div
            :ref="stripRef(item.universe)"
            :data-universe-labels="item.universe"
            class="flex flex-wrap flex-1"
            @pointerdown="onStripPointerDown($event, item.universe)"
            @pointermove="onStripPointerMove($event, item.universe)"
            @pointerup="onStripPointerUp($event, item.universe)"
            @pointercancel="onStripPointerUp($event, item.universe)"
          />
        </div>
        </template>
      </div>
    </div>
  </div>
</template>

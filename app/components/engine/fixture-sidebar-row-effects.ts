/**
 * Tree-wide reactions of the fixture sidebar that used to run in every row
 * instance (one watcher per row). With a windowed tree most rows are not
 * mounted, so they run once in `FixtureSidebar` and reproduce what the
 * per-row watchers did:
 *
 * - canvas hover: the row of the fixture under the 2D-canvas pointer scrolls
 *   into view ('nearest') when it becomes highlighted,
 * - "Show original" (link rows): expands the groups on the fixture's primary
 *   chain, scrolls its row into view (centred, smooth) and flashes it,
 * - stale rename / focus state of rows that left the tree is dropped.
 */
import { nextTick, onBeforeUnmount, watch } from 'vue';
import type { FixtureGroup, SceneNode } from '~/utils/engine/core/group';
import { useCanvasHoverStore } from '~/stores/canvas-hover-store';
import { useSidebarReveal } from './composables/use-sidebar-reveal';
import { hasRow, type SceneTree } from './fixture-sidebar-tree';
import { ROW_UNITS, rowTopUnits } from './fixture-sidebar-layout';

/** Scrolls layout boxes into view ('nearest', in order); false = no geometry (see `useTreeViewport`). */
export type ScrollUnitsIntoView = (boxes: readonly { top: number; height: number }[]) => boolean;

/**
 * Scrolls a node's row into view like `element.scrollIntoView(options)`.
 * A row outside the mounted window is pinned first (mounted at its exact
 * position), so the browser scrolls exactly as if every row existed.
 */
export async function scrollRowIntoView(tree: SceneTree, node: SceneNode, options: ScrollIntoViewOptions) {
  let el = tree.rowElement(node);
  if (!el) {
    tree.scrollTarget.value = node;
    await nextTick();
    el = tree.rowElement(node);
  }
  el?.scrollIntoView?.(options);
}

/**
 * Canvas hover → scroll the highlighted row into view.
 *
 * A row is highlighted while its fixture is hovered on the canvas and it is
 * not selected (or the hover is a swap target). The old per-row watcher fired
 * when that flag turned true for a mounted row; rows mounted while already
 * highlighted (a group expanding) did not scroll. Layout-only changes
 * therefore just update the remembered row here.
 *
 * The scroll runs at most once per frame (before it is painted): the rows
 * highlighted since the last frame are scrolled to in order ('nearest'), the
 * position computed from their layout position (`scrollUnits`), so an
 * off-screen row is neither pinned, mounted nor measured — only the window
 * of the new position is rendered. Without a measured geometry (hidden tree)
 * the rows are scrolled into view as elements, as before.
 */
export function useHoverScroll(tree: SceneTree, selectedIds: () => ReadonlySet<string | number>, scrollUnits?: ScrollUnitsIntoView) {
  const canvasHover = useCanvasHoverStore();
  /** Row highlighted at the last evaluation. */
  let lastHot: SceneNode | null = null;
  /** Rows to scroll to in the next frame, in order. */
  let pending: SceneNode[] = [];
  /** Scheduled frame (0 = none). */
  let frame = 0;

  /** The row that is highlighted now (null = none). */
  function hotRow(): SceneNode | null {
    const id = canvasHover.hoveredFixtureId;
    if (id === null) return null;
    const node = tree.layout.value.fixtureRows.get(id);
    if (!node) return null;
    return !selectedIds().has(node.id) || canvasHover.isSwapTarget ? node : null;
  }

  /** Scrolls to the rows highlighted since the last frame. */
  function flush() {
    frame = 0;
    const nodes = pending;
    pending = [];
    const layout = tree.layout.value;
    const boxes: { top: number; height: number }[] = [];
    for (const node of nodes) {
      const top = rowTopUnits(layout, node);
      if (top !== null) boxes.push({ top, height: ROW_UNITS });
    }
    if (boxes.length === nodes.length && scrollUnits?.(boxes)) return;
    // 'nearest' = no scroll when the row is already in view.
    for (const node of nodes) void scrollRowIntoView(tree, node, { block: 'nearest' });
  }

  watch(
    [() => canvasHover.hoveredFixtureId, () => canvasHover.isSwapTarget, selectedIds, () => tree.layout.value],
    ([id, swap, sel], [oldId, oldSwap, oldSel]) => {
      const hot = hotRow();
      const prev = lastHot;
      lastHot = hot;
      const layoutOnly = id === oldId && swap === oldSwap && sel === oldSel;
      if (layoutOnly || !hot || hot === prev) return;
      pending.push(hot);
      if (frame === 0) frame = requestAnimationFrame(flush);
    },
  );

  onBeforeUnmount(() => {
    if (frame !== 0) cancelAnimationFrame(frame);
    frame = 0;
    pending = [];
  });
}

/**
 * "Show original" from a link row. Reproduces the per-row watchers: every
 * group of the fixture's primary chain that had a row expands — i.e. from the
 * top down until the first group that was collapsed (deeper groups had no row
 * yet). The fixture's row scrolls + flashes only if it had a row before.
 */
export function useRevealOriginal(tree: SceneTree, roots: () => readonly SceneNode[]) {
  const { revealTarget } = useSidebarReveal();

  watch(revealTarget, async (target) => {
    if (!target) return;
    const { fixture } = target;
    const hadRow = hasRow(fixture, roots());
    const chain: FixtureGroup[] = [];
    for (let n = fixture.parent; n; n = n.parent) chain.unshift(n);
    if (chain.length === 0 || roots().includes(chain[0]!)) {
      for (const group of chain) {
        const wasOpen = group.expanded;
        tree.setExpanded(group, true);
        if (!wasOpen) break;
      }
    }
    if (!hadRow) return;
    // Wait for the parent groups to expand before scrolling.
    await nextTick();
    await scrollRowIntoView(tree, fixture, { block: 'center', behavior: 'smooth' });
    tree.flash(fixture);
  });
}

/**
 * Drops rename / focus state of rows that left the tree (group collapsed,
 * node deleted): their row instances used to be destroyed with it.
 */
export function usePruneRowState(tree: SceneTree, roots: () => readonly SceneNode[]) {
  watch(() => tree.layout.value, () => {
    for (const node of tree.editing.value.keys()) {
      if (!hasRow(node, roots())) tree.stopEditing(node);
    }
    const focused = tree.focused.value;
    if (focused) {
      const node = 'fixture' in focused ? focused.group : focused;
      if (!hasRow(node, roots()) || ('fixture' in focused && !focused.group.expanded)) tree.focused.value = null;
    }
    const target = tree.scrollTarget.value;
    if (target && !hasRow(target, roots())) tree.scrollTarget.value = null;
  });
}


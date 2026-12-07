/**
 * Geometry of the fixture sidebar's scene tree, used to window it: only the
 * rows in and near the viewport of the sidebar's scroll container are
 * mounted, every skipped run of rows is replaced by one spacer of exactly the
 * same height. The DOM nesting stays as before (root `SidebarMenu`, one
 * `SidebarMenuSub` per expanded group), so each list is windowed on its own.
 *
 * All sizes are in Tailwind spacing units (`var(--spacing)` = 0.25rem), the
 * unit the rows' classes are written in, so spacers stay exact under any root
 * font size or zoom:
 *
 * - a row (`SidebarMenuButton` `h-8`, fixed height): 8,
 * - the gap between list items (`gap-1`): 1,
 * - an expanded group's sub list (`SidebarMenuSub` `py-0.5`): 0.5 above and
 *   below its items; a collapsed group renders only its row (its
 *   `CollapsibleContent` is `hidden`).
 */
import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';
import type { Fixture } from '~/utils/engine/core/fixture';

// ── Row geometry (Tailwind spacing units) ────────────────────────────────

/** Height of one row (`h-8`). */
export const ROW_UNITS = 8;
/** Gap between two items of a list (`gap-1`). */
export const GAP_UNITS = 1;
/** Padding above and below the items of a group's sub list (`py-0.5`). */
export const SUB_PAD_UNITS = 0.5;

// ── Layout ───────────────────────────────────────────────────────────────

/**
 * One list of the tree: the root list or an expanded group's sub list. Its
 * items are `children` followed by the link rows of `links`.
 */
export interface ListLayout {
  /** Owning group (null = scene root). */
  owner: FixtureGroup | null;
  children: readonly SceneNode[];
  links: readonly Fixture[];
  /** Item tops, absolute: units below the top of the root list. */
  tops: Float64Array;
  /** Item heights (a group's height includes its expanded sub list). */
  heights: Float64Array;
}

/** Geometry of the whole visible tree (groups descended only when expanded). */
export interface SceneLayout {
  root: ListLayout;
  /** Sub lists of the expanded groups that are visible in the tree. */
  lists: Map<FixtureGroup, ListLayout>;
  /** Nodes that have a row, in row order (pre-order; link rows excluded). */
  visibleNodes: SceneNode[];
  /** Fixture rows by `String(id)`. */
  fixtureRows: Map<string, Fixture>;
  /** Height of the root list. */
  totalUnits: number;
}

/** Number of items of a list. */
export function listSize(list: ListLayout): number {
  return list.children.length + list.links.length;
}

/**
 * Top of a node's row (units below the top of the root list), or null when
 * it has no row in `layout` (an ancestor collapsed, not in the tree).
 */
export function rowTopUnits(layout: SceneLayout, node: SceneNode): number | null {
  const list = node.parent ? layout.lists.get(node.parent) : layout.root;
  if (!list) return null;
  const index = list.children.indexOf(node);
  return index < 0 ? null : list.tops[index]!;
}

/** Lays out the visible tree of `nodes` (O(visible rows)). */
export function buildSceneLayout(nodes: readonly SceneNode[]): SceneLayout {
  const lists = new Map<FixtureGroup, ListLayout>();
  const visibleNodes: SceneNode[] = [];
  const fixtureRows = new Map<string, Fixture>();

  /** Lays out one list starting at `top`; returns it and its height. */
  function layoutList(owner: FixtureGroup | null, children: readonly SceneNode[], links: readonly Fixture[], top: number) {
    const n = children.length + links.length;
    const tops = new Float64Array(n);
    const heights = new Float64Array(n);
    let y = top;
    for (let i = 0; i < children.length; i++) {
      if (i > 0) y += GAP_UNITS;
      const node = children[i]!;
      tops[i] = y;
      visibleNodes.push(node);
      let h = ROW_UNITS;
      if (node instanceof FixtureGroup) {
        if (node.expanded) {
          const sub = layoutList(node, node.children, node.links, y + ROW_UNITS + SUB_PAD_UNITS);
          lists.set(node, sub.list);
          h += SUB_PAD_UNITS + sub.height + SUB_PAD_UNITS;
        }
      }
      else fixtureRows.set(String(node.id), node);
      heights[i] = h;
      y += h;
    }
    for (let j = 0; j < links.length; j++) {
      const i = children.length + j;
      if (i > 0) y += GAP_UNITS;
      tops[i] = y;
      heights[i] = ROW_UNITS;
      y += ROW_UNITS;
    }
    return { list: { owner, children, links, tops, heights }, height: y - top };
  }

  const { list: root, height } = layoutList(null, nodes, [], 0);
  return { root, lists, visibleNodes, fixtureRows, totalUnits: height };
}

// ── Windowing ────────────────────────────────────────────────────────────

/** Vertical range of the tree that should be mounted (units, root-list relative). */
export interface TreeViewport {
  top: number;
  bottom: number;
  /**
   * Mount exactly the items overlapping the range (no chunk alignment): the
   * visible rows right after a programmatic jump, before the overscan
   * follows (see `useTreeViewport`).
   */
  exact?: boolean;
}

/** Items are mounted in aligned chunks, so scrolling re-renders only at chunk borders. */
export const WINDOW_CHUNK = 16;

/** First index `i` in `[0, n)` with `pred(i)` true (pred monotone false→true); `n` if none. */
function lowerBound(n: number, pred: (i: number) => boolean): number {
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (pred(mid)) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/**
 * Indices of a list to mount: the items overlapping `view` (widened to
 * `WINDOW_CHUNK`-aligned borders) plus the `pinned` ones, sorted, unique.
 */
export function windowIndices(list: ListLayout, view: TreeViewport, pinned: readonly number[] = []): number[] {
  const n = listSize(list);
  const { tops, heights } = list;
  // First item reaching below the view top, first item starting at/after its bottom.
  const s0 = lowerBound(n, i => tops[i]! + heights[i]! > view.top);
  const e0 = lowerBound(n, i => tops[i]! >= view.bottom);
  const out: number[] = [];
  if (s0 < e0) {
    const chunk = view.exact ? 1 : WINDOW_CHUNK;
    const s = Math.floor(s0 / chunk) * chunk;
    const e = Math.min(n, Math.ceil(e0 / chunk) * chunk);
    for (let i = s; i < e; i++) out.push(i);
  }
  if (pinned.length === 0) return out;
  const set = new Set(out);
  for (const p of pinned) if (p >= 0 && p < n) set.add(p);
  return [...set].sort((a, b) => a - b);
}

/** A mounted item of a list, or a spacer standing in for a run of skipped items. */
export type WindowEntry =
  | { kind: 'node'; key: string | number; node: SceneNode }
  | { kind: 'link'; key: string; fixture: Fixture }
  | { kind: 'spacer'; key: string; units: number };

/** Height of the skipped items `[a, b)` including the gaps between them. */
export function spanUnits(list: ListLayout, a: number, b: number): number {
  return list.tops[b - 1]! + list.heights[b - 1]! - list.tops[a]!;
}

/**
 * Entries of a list for the mounted `indices` (sorted): the items, with one
 * spacer for each run of skipped items. A spacer takes the place of its run
 * in the flex column, so together with the list's gaps it has exactly the
 * skipped items' height.
 */
export function windowEntries(list: ListLayout, indices: readonly number[]): WindowEntry[] {
  const n = listSize(list);
  const out: WindowEntry[] = [];
  const pushSpacer = (a: number, b: number) => {
    if (b > a) out.push({ kind: 'spacer', key: `__spacer:${a}`, units: spanUnits(list, a, b) });
  };
  let next = 0;
  for (const i of indices) {
    pushSpacer(next, i);
    if (i < list.children.length) {
      const node = list.children[i]!;
      out.push({ kind: 'node', key: node.id, node });
    }
    else {
      const fixture = list.links[i - list.children.length]!;
      out.push({ kind: 'link', key: `link:${fixture.id}`, fixture });
    }
    next = i + 1;
  }
  pushSpacer(next, n);
  return out;
}

/** Inline style of a spacer: the same unit the rows' Tailwind classes use. */
export function spacerStyle(units: number): { height: string } {
  return { height: `calc(var(--spacing, 0.25rem) * ${units})` };
}

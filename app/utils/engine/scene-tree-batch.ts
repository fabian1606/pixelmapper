/**
 * Bulk edits of the scene tree's sibling lists (a group's `children` or the
 * scene root) for the tree commands (group, ungroup, delete, move).
 *
 * The commands used to handle one node at a time: `indexOf` per node,
 * `removeChild` (a filtered copy of `children`) or `indexOf` + `splice` on
 * the root per node, and `splice` inserts per node. With thousands of nodes
 * in one list that is O(n²). These helpers produce exactly the same lists
 * (same order, same `parent` pointers, same in-place vs. replaced arrays)
 * with one pass per touched list. Where the per-node sequence could behave
 * differently from a bulk pass (negative or repeated indexes, repeated
 * nodes, nodes still attached somewhere), `insertAscending` replays the
 * per-node sequence instead.
 */
import { FixtureGroup, type SceneNode } from './core/group';
import { indexPositions } from './id-index';

/** A node and the list it sits in (`null` = scene root). */
export interface PlacedNode {
  node: SceneNode;
  parent: FixtureGroup | null;
}

/** A node, its list and its position there (restore point for undo). */
export interface IndexedNode extends PlacedNode {
  index: number;
}

/** Sibling list of `parent` (its children, or the scene root). */
function listOf(rootNodes: SceneNode[], parent: FixtureGroup | null): SceneNode[] {
  return parent ? parent.children : rootNodes;
}

/** Entries grouped by list, keeping their order. */
function byContainer<T extends PlacedNode>(entries: readonly T[]): Map<FixtureGroup | null, T[]> {
  const map = new Map<FixtureGroup | null, T[]>();
  for (const e of entries) {
    const list = map.get(e.parent);
    if (list) list.push(e);
    else map.set(e.parent, [e]);
  }
  return map;
}

/**
 * Position of each entry's node in its list (`parent.children.indexOf(node)`
 * or `rootNodes.indexOf(node)`, -1 when missing), one pass per list.
 */
export function positionsInContainers(rootNodes: SceneNode[], entries: readonly PlacedNode[]): number[] {
  const positions = new Map<FixtureGroup | null, Map<SceneNode, number>>();
  for (const [parent, list] of byContainer(entries)) {
    positions.set(parent, indexPositions(listOf(rootNodes, parent), new Set(list.map(e => e.node))));
  }
  return entries.map(e => positions.get(e.parent)!.get(e.node) ?? -1);
}

/**
 * Removes each entry's node from its recorded list. Same end state as the
 * per-node loop `parent ? parent.removeChild(node) : rootNodes.splice(rootNodes.indexOf(node), 1)`
 * (the root drops the first occurrence per entry, in place; a group gets a
 * filtered copy of `children` and the node's `parent` is cleared).
 */
export function removeFromContainers(rootNodes: SceneNode[], entries: readonly PlacedNode[]): void {
  for (const [parent, list] of byContainer(entries)) {
    if (parent) {
      parent.removeChildren(new Set(list.map(e => e.node)));
      continue;
    }
    // Root: drop the first `count` occurrences of each node, compacting in place.
    const pending = new Map<SceneNode, number>();
    for (const e of list) pending.set(e.node, (pending.get(e.node) ?? 0) + 1);
    let w = 0;
    for (let r = 0; r < rootNodes.length; r++) {
      const node = rootNodes[r]!;
      const left = pending.get(node);
      if (left) {
        pending.set(node, left - 1);
        continue;
      }
      rootNodes[w++] = node;
    }
    rootNodes.length = w;
  }
}

/** How the replaced per-node insert treated indexes and groups. */
export interface InsertMode {
  /** Group inserts went through `insertChildAt` (detaches from the old parent first). */
  insertChildAt: boolean;
  /** Indexes were clamped to the list length (root / group). */
  clampRoot: boolean;
  clampGroup: boolean;
  /** Indexes were clamped to >= 0. */
  clampZero: boolean;
}

/** The per-node insert sequence (the original loop; reference + fallback). */
function insertSequentially(rootNodes: SceneNode[], points: readonly IndexedNode[], mode: InsertMode): void {
  for (const pt of points) {
    const list = listOf(rootNodes, pt.parent);
    let index = pt.index;
    if (pt.parent ? mode.clampGroup : mode.clampRoot) index = Math.min(index, list.length);
    if (mode.clampZero) index = Math.max(0, index);
    if (pt.parent) {
      if (mode.insertChildAt) {
        pt.parent.insertChildAt(pt.node, index);
      } else {
        pt.parent.children.splice(index, 0, pt.node);
        pt.node.parent = pt.parent;
      }
    } else {
      rootNodes.splice(index, 0, pt.node);
      pt.node.parent = null;
    }
  }
}

/** Inserts `nodes` (ascending target positions) into `list` in place, one pass. */
function mergeInto(list: SceneNode[], points: readonly IndexedNode[]): void {
  const out: SceneNode[] = [];
  let p = 0;
  for (const pt of points) {
    while (out.length < pt.index && p < list.length) out.push(list[p++]!);
    out.push(pt.node);
  }
  while (p < list.length) out.push(list[p++]!);
  for (let i = 0; i < out.length; i++) list[i] = out[i]!;
  list.length = out.length;
}

/**
 * Inserts each point's node at its index, in the given order, exactly like
 * the per-node loop described by `mode` (one `splice` / `insertChildAt` per
 * point). When every index is a non-negative integer, every node is distinct
 * and detached (`parent === null`), and the indexes per list strictly
 * ascend, a sequence of per-node inserts equals one merge per list (each
 * node lands at its index; indexes past the end append). Otherwise the
 * per-node sequence runs.
 */
export function insertAscending(rootNodes: SceneNode[], points: readonly IndexedNode[], mode: InsertMode): void {
  const nodes = new Set<SceneNode>();
  const lastIndex = new Map<FixtureGroup | null, number>();
  let fast = true;
  for (const pt of points) {
    const prev = lastIndex.get(pt.parent);
    if (!Number.isInteger(pt.index) || pt.index < 0 || nodes.has(pt.node) || pt.node.parent !== null
      || (prev !== undefined && pt.index <= prev)) {
      fast = false;
      break;
    }
    nodes.add(pt.node);
    lastIndex.set(pt.parent, pt.index);
  }
  if (!fast) {
    insertSequentially(rootNodes, points, mode);
    return;
  }
  for (const [parent, list] of byContainer(points)) {
    mergeInto(listOf(rootNodes, parent), list);
    for (const pt of list) pt.node.parent = parent;
  }
}

/** Exposed for the equivalence tests only. */
export const insertSequentiallyForTest = insertSequentially;

/**
 * Shift-range selection over the fixture sidebar's visible row order.
 *
 * The visible order (the scene tree flattened, descending only into
 * expanded groups) defines what "between two rows" means. A shift-click used
 * to flatten and search the whole visible tree per click; `ProjectEditor`
 * now builds a `VisibleRowOrder` once per tree / expansion change and
 * `rangeSelection` answers from its id index (same answers as the scans).
 */
import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';

/** Scene node ids. */
type NodeId = string | number;

/** The visible rows in order plus id → first row index. */
export interface VisibleRowOrder {
  flat: readonly SceneNode[];
  firstIndex: ReadonlyMap<NodeId, number>;
}

/**
 * The scene tree in sidebar row order: every node, followed by the rows of
 * its children when it is an expanded group (collapsed groups contribute
 * just their own row). Iterative, so huge groups do not hit argument-count
 * or recursion limits.
 */
export function flattenVisibleNodes(nodes: readonly SceneNode[]): SceneNode[] {
  const out: SceneNode[] = [];
  // Stack of (list, next position) frames: a depth-first walk in list order.
  const stack: { list: readonly SceneNode[]; at: number }[] = [{ list: nodes, at: 0 }];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.at >= frame.list.length) {
      stack.pop();
      continue;
    }
    const node = frame.list[frame.at++]!;
    out.push(node);
    if (node instanceof FixtureGroup && node.expanded) stack.push({ list: node.children, at: 0 });
  }
  return out;
}

/** Visible order of `nodes` with its first-index map. */
export function buildVisibleRowOrder(nodes: readonly SceneNode[]): VisibleRowOrder {
  const flat = flattenVisibleNodes(nodes);
  const firstIndex = new Map<NodeId, number>();
  for (let i = 0; i < flat.length; i++) {
    const id = flat[i]!.id;
    if (!firstIndex.has(id)) firstIndex.set(id, i);
  }
  return { flat, firstIndex };
}

/**
 * Id of the first visible row whose id is selected, or null
 * (= `flat.find(n => selected.has(n.id))?.id`), O(selection).
 */
function firstSelectedId(order: VisibleRowOrder, selected: ReadonlySet<NodeId>): NodeId | null {
  let best = Infinity;
  for (const id of selected) {
    const i = order.firstIndex.get(id);
    if (i !== undefined && i < best) best = i;
  }
  return Number.isFinite(best) ? order.flat[best]!.id : null;
}

/**
 * The selection a shift-click on `id` makes, or null when it is no range
 * (no usable anchor, or anchor = clicked row): every leaf fixture between
 * the anchor row and the clicked row. The anchor is `anchor` when it still
 * has a row, else the first visible selected row. Expanded group headers
 * are skipped (their children are rows of the slice); a collapsed group
 * contributes all of its leaf fixtures.
 */
export function rangeSelection(
  order: VisibleRowOrder,
  anchor: NodeId | null,
  id: NodeId,
  selected: ReadonlySet<NodeId>,
): Set<NodeId> | null {
  let from = anchor;
  if (from === null || !order.firstIndex.has(from)) from = firstSelectedId(order, selected);
  const a = from !== null ? (order.firstIndex.get(from) ?? -1) : -1;
  const b = order.firstIndex.get(id) ?? -1;
  if (a === -1 || b === -1 || a === b) return null;
  const [lo, hi] = a < b ? [a, b] : [b, a];
  const ids = order.flat.slice(lo, hi + 1).flatMap(n =>
    n instanceof FixtureGroup
      ? (n.expanded ? [] : n.getAllFixtures().map(f => f.id))
      : [n.id],
  );
  return new Set(ids);
}

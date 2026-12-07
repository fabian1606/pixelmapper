import type { SerializedFixture, SerializedNode } from '~/utils/engine/serialize';
import type { EntityId } from '../types';

/**
 * Per-adapter-call id index of a serialized scene tree.
 *
 * `findNode` walks the whole tree per lookup, so an adapter that checks every
 * id of a payload (one per channel / fixture) was O(items · tree) — quadratic
 * at 1M channels. `indexSceneNodes` walks the tree once in the same order
 * (pre-order, groups before their children) and keeps the FIRST node per id,
 * so `index.get(id)` equals `findNode(nodes, id)` for every id.
 *
 * Build it inside the adapter call and drop it with the call (never cache it
 * across calls: the state it indexes may change between rebases).
 */

// ── Index ────────────────────────────────────────────────────────────────────

/** id → first node in pre-order (same answer as `findNode`). */
export type SceneNodeIndex = Map<EntityId, SerializedNode>;

/** Walks the tree once (iteratively, no recursion limit) and indexes it. */
export function indexSceneNodes(nodes: SerializedNode[] | undefined): SceneNodeIndex {
  const index: SceneNodeIndex = new Map();
  // Explicit stack of [list, position] frames reproduces the recursive
  // pre-order walk of `findNode` exactly.
  const stack: Array<{ list: SerializedNode[]; at: number }> = [{ list: nodes ?? [], at: 0 }];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.at >= frame.list.length) {
      stack.pop();
      continue;
    }
    const node = frame.list[frame.at++]!;
    if (!index.has(node.id)) index.set(node.id, node);
    if (node._type === 'group') stack.push({ list: node.children ?? [], at: 0 });
  }
  return index;
}

/**
 * Lookup equal to `list.find(x => x.id === id)` for a payload list, built
 * lazily on the first lookup. Payloads are untrusted JSON: when the list
 * holds a nullish entry (where `find` would throw on `.id`) or is not an
 * array, misses fall back to the original `find` so the very same error is
 * thrown at the very same point.
 */
export function lazyFindById<T extends { id: EntityId }>(list: T[] | undefined): (id: EntityId) => T | undefined {
  let index: Map<EntityId, T> | undefined;
  let exact = true;
  return (id) => {
    if (!list) return undefined;
    if (!index) {
      index = new Map();
      if (!Array.isArray(list)) exact = false;
      else {
        for (const item of list) {
          // `find` reaches this entry only after missing all earlier ones.
          if (item === null || item === undefined) { exact = false; break; }
          if (!index.has(item.id)) index.set(item.id, item);
        }
      }
    }
    const hit = index.get(id);
    if (hit !== undefined || exact) return hit;
    return list.find(b => b.id === id);
  };
}

/** Fixture by id from an index (same answer as `findFixture`). */
export function fixtureFromIndex(index: SceneNodeIndex, id: EntityId): SerializedFixture | undefined {
  const node = index.get(id);
  return node?._type === 'fixture' ? node : undefined;
}

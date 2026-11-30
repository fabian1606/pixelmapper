import type { EntityId } from './types';
import type { MergeContext } from './context';

/**
 * Ordering rule of entity-list merges (ADR 0004 §3.3):
 * "remote order, with local-only additions inserted after their local
 * predecessor".
 *
 * Refinement (documented in `architecture/offline/wp-merge.md`): the relative
 * order of entities present on all three sides is itself treated like a field.
 * If only the local side reordered them, the local order is the skeleton
 * (otherwise an offline reorder would silently be dropped). If both sides
 * reordered them differently, local wins and an `order` conflict is reported.
 * In every other case the remote order is the skeleton, as the ADR states.
 */

// ── Helpers ──────────────────────────────────────────────────────────────────

/** `list` restricted to ids contained in `keep`, order preserved. */
function filterIds(list: EntityId[], keep: Set<EntityId>): EntityId[] {
  return list.filter(id => keep.has(id));
}

/** Order-sensitive equality of two id sequences. */
function sameSequence(a: EntityId[], b: EntityId[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

/**
 * Insert every id of `kept` missing from `result` after its nearest
 * predecessor in `source` that is already placed (or at the front).
 * Processing in source order keeps consecutive insertions in sequence.
 */
function insertMissing(result: EntityId[], source: EntityId[], kept: Set<EntityId>): void {
  // Linked list over `result` instead of `indexOf` + `splice` per insertion
  // (O(n) each → quadratic for many offline additions). "Insert right after
  // the nearest placed source predecessor" only needs that predecessor's
  // node, never its numeric position.
  const HEAD = -1;
  const next: number[] = [];
  const values: EntityId[] = [];
  const nodeOf = new Map<EntityId, number>();
  let tail = HEAD;
  let first = HEAD;
  /** Appends `id` as a new node after `after` (HEAD = at the front). */
  const insertAfter = (after: number, id: EntityId): number => {
    const node = values.length;
    values.push(id);
    if (after === HEAD) { next.push(first); first = node; }
    else { next.push(next[after]!); next[after] = node; }
    if (next[node] === HEAD) tail = node;
    return node;
  };
  // `indexOf` finds the FIRST occurrence: keep the first node per id.
  for (const id of result) {
    const node = insertAfter(tail, id);
    if (!nodeOf.has(id)) nodeOf.set(id, node);
  }
  const placed = new Set(result);
  // Nearest predecessor of the current source index already in the list.
  // Membership only grows and only `source[index]` can join at step
  // `index`, so a running "last placed" node equals the backward scan.
  let lastPlaced = HEAD;
  source.forEach((id) => {
    if (kept.has(id) && !placed.has(id)) {
      const node = insertAfter(lastPlaced, id);
      if (!nodeOf.has(id)) nodeOf.set(id, node);
      placed.add(id);
    }
    const node = nodeOf.get(id);
    if (node !== undefined) lastPlaced = node;
  });
  // Write the list back into `result` in place.
  result.length = 0;
  for (let n = first; n !== HEAD; n = next[n]!) result.push(values[n]!);
}

// ── Public (module) API ──────────────────────────────────────────────────────

/**
 * Final id order of a merged entity list.
 * `kept` is the set of ids that survive the merge; every kept id appears in
 * `local` or `remote`.
 */
export function mergeOrder(
  base: EntityId[],
  local: EntityId[],
  remote: EntityId[],
  kept: Set<EntityId>,
  ctx: MergeContext,
): EntityId[] {
  // Relative order of the entities all three sides share.
  const localSet = new Set(local);
  const remoteSet = new Set(remote);
  const common = new Set(base.filter(id => localSet.has(id) && remoteSet.has(id)));
  const baseCommon = filterIds(base, common);
  const localCommon = filterIds(local, common);
  const remoteCommon = filterIds(remote, common);
  const localReordered = !sameSequence(baseCommon, localCommon);
  const remoteReordered = !sameSequence(baseCommon, remoteCommon);

  let useLocal = localReordered && !remoteReordered;
  if (localReordered && remoteReordered && !sameSequence(localCommon, remoteCommon)) {
    // True ordering conflict: local wins (ADR D4).
    useLocal = true;
    ctx.conflicts.push({
      entityId: ctx.entityId,
      path: ctx.path,
      base: baseCommon,
      local: localCommon,
      remote: remoteCommon,
      kind: 'order',
    });
  }

  const skeleton = useLocal ? local : remote;
  const other = useLocal ? remote : local;
  const result = filterIds(skeleton, kept);
  insertMissing(result, other, kept);
  return result;
}

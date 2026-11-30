/**
 * Per-operation lookup indexes (id → object, object → position).
 *
 * Editing code used to call `list.find(x => x.id === id)` or
 * `list.indexOf(node)` once per changed item, which is O(items · list) and
 * quadratic at 1M channels / ~333k fixtures. These helpers build the index
 * once per operation (O(list)) and give the exact same answers as the scans
 * they replace:
 * - `indexById` keeps the FIRST item per id, like `Array.prototype.find`;
 * - `indexPositions` keeps the FIRST position per item, like `indexOf`.
 * Ids are compared with SameValueZero (Map semantics), which equals `===`
 * for the string / number ids used here (only `NaN` differs).
 *
 * The indexes are snapshots: build them after the list's last mutation that
 * matters and drop them with the operation (no caching across operations,
 * so a stale index can never leak into later edits).
 */

/** Anything with an id (fixtures, groups, snapshots, presets). */
export interface HasId {
  id: string | number;
}

/** id → first item with that id (same result as `items.find(x => x.id === id)`). */
export function indexById<T extends HasId>(items: Iterable<T>): Map<T['id'], T> {
  const map = new Map<T['id'], T>();
  for (const item of items) {
    if (!map.has(item.id)) map.set(item.id, item);
  }
  return map;
}

/**
 * item → first position in `list` (same result as `list.indexOf(item)`;
 * a missing item yields `undefined`, callers map it to -1).
 * With `only`, positions are recorded just for those items.
 */
export function indexPositions<T>(list: readonly T[], only?: ReadonlySet<T>): Map<T, number> {
  const map = new Map<T, number>();
  for (let i = 0; i < list.length; i++) {
    const item = list[i] as T;
    if (only && !only.has(item)) continue;
    if (!map.has(item)) map.set(item, i);
  }
  return map;
}

/** Up to this many lookups a plain scan beats building an index. */
const SCAN_LOOKUP_LIMIT = 8;

/**
 * id → first item lookup for `lookups` expected calls: a plain `find` for a
 * handful (no O(list) index build for a single nudged fixture), an
 * `indexById` map otherwise. Both give the same answers.
 */
export function createIdLookup<T extends HasId>(items: readonly T[], lookups: number): (id: T['id']) => T | undefined {
  if (lookups <= SCAN_LOOKUP_LIMIT) return id => items.find(item => item.id === id);
  const map = indexById(items);
  return id => map.get(id);
}

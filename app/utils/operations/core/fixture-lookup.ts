/**
 * Per-call fixture lookups for the core operations.
 *
 * Operations resolve agent-supplied ids tolerantly (`String(a) === String(b)`,
 * so `1` finds the fixture stored as `'1'` and vice versa). Doing that with
 * `list.find` once per id is O(ids · fixtures) — quadratic when an op touches
 * every fixture of a 1M-channel project. These helpers index once per call and
 * answer exactly like the scans they replace (FIRST match per id string).
 *
 * Build them inside one operation call and drop them with it; they are
 * snapshots of the list they were built from.
 */
import { useEngineStore } from '~/stores/engine-store';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { CoreReadApi, FixtureInfo } from '../read-api';

/** Anything with a fixture / node id. */
interface HasLooseId {
  id: string | number;
}

/**
 * `String(id)` → first item (same as `items.find(x => String(x.id) === String(id))`).
 */
export function indexByStringId<T extends HasLooseId>(items: Iterable<T>): Map<string, T> {
  const map = new Map<string, T>();
  for (const item of items) {
    const key = String(item.id);
    if (!map.has(key)) map.set(key, item);
  }
  return map;
}

/**
 * Stored-id resolver over `read.fixtures()`, indexed on first use. Equals
 * `read.fixtures().find(f => String(f.id) === String(id))?.id ?? null` as
 * long as the project is not changed between lookups (one op call).
 */
export function createIdResolver(read: CoreReadApi): (id: string | number) => string | number | null {
  let index: Map<string, FixtureInfo> | undefined;
  return (id) => {
    index ??= indexByStringId(read.fixtures());
    return index.get(String(id))?.id ?? null;
  };
}

/**
 * Lookup of live fixture models by loose id over the store's `flatFixtures`,
 * built on first use. Equals `flatFixtures.find(f => String(f.id) === String(id))`.
 */
export function createLiveFixtureLookup(): (id: string | number) => Fixture | undefined {
  let index: Map<string, Fixture> | undefined;
  return (id) => {
    index ??= indexByStringId(useEngineStore().flatFixtures as Fixture[]);
    return index.get(String(id));
  };
}

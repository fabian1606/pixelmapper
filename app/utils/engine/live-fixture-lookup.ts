/**
 * Fixture lookups backed by the engine store's fixture index.
 *
 * UI and live-op code used to answer "which fixture has this id" with a
 * `flatFixtures.find(...)` per call, i.e. O(fixtures) per click, pointer
 * move, scrub frame or op entry. The store keeps an index of its flat list
 * (`getFixtureById`, `fixtureIndexOf`, rebuilt only when the list content
 * or the patch changed); these helpers answer exactly like the scans they
 * replace, but through that index:
 *
 * - `liveFixtureByStringId` = `flatFixtures.find(f => String(f.id) === String(key))`;
 * - `createFixtureListLookup` / `createLiveIdLookup` work on any list: the
 *   store's index when the list IS the store's live `flatFixtures` array,
 *   the old scan (or a per-call index) otherwise, so replay contexts,
 *   snapshots and test lists keep their exact answers.
 */
import { toRaw } from 'vue';
import type { Fixture } from '~/utils/engine/core/fixture';
import { createIdLookup } from './id-index';

/** The part of the engine store these helpers read. */
export interface FixtureIndexSource {
  /** The live flat fixture list (computed; a new array after every tree change). */
  readonly flatFixtures: readonly Fixture[];
  /** First fixture with `id` (as `flatFixtures.find(f => f.id === id)`). */
  getFixtureById(id: string | number): Fixture | undefined;
  /** First flat index of `fixture` (as `flatFixtures.indexOf`), -1 when absent. */
  fixtureIndexOf(fixture: Fixture): number;
}

/** Fixture ids are strings or numbers. */
type FixtureId = string | number;

/** True when `list` is the store's live flat list (so its index answers for it). */
export function isLiveFixtureList(store: Partial<FixtureIndexSource>, list: readonly Fixture[]): boolean {
  const live = store.flatFixtures;
  return live != null && typeof store.getFixtureById === 'function' && toRaw(list) === toRaw(live);
}

/**
 * First live fixture whose `String(id)` equals `String(key)`, O(1); the same
 * answer as `flatFixtures.find(f => String(f.id) === String(key))`.
 *
 * Only two ids print as a given string: the string itself and the number
 * `Number(key)` when that number prints as `key` ('1' ↔ 1, not '01'). Both
 * first hits are looked up; the one earlier in the list wins.
 */
export function liveFixtureByStringId(store: FixtureIndexSource, key: FixtureId): Fixture | undefined {
  const text = String(key);
  const byString = store.getFixtureById(text);
  const asNumber = Number(text);
  const byNumber = String(asNumber) === text ? store.getFixtureById(asNumber) : undefined;
  if (!byNumber) return byString;
  if (!byString) return byNumber;
  return store.fixtureIndexOf(byString) <= store.fixtureIndexOf(byNumber) ? byString : byNumber;
}

/** Per-call lookups over a fixture list that may or may not be the live one. */
export interface FixtureListLookup {
  /** First fixture with `id` (`list.find(f => f.id === id)`). */
  byId(id: FixtureId): Fixture | undefined;
  /** First fixture with `String(f.id) === String(key)`. */
  byStringId(key: FixtureId): Fixture | undefined;
  /** First fixture (list order) whose id is in `ids` (`list.find(f => ids.has(f.id))`). */
  firstIn(ids: ReadonlySet<FixtureId>): Fixture | undefined;
}

/**
 * Lookups over `getList()` (read on every call, like the scans it replaces):
 * through the store's index when the list is the live `flatFixtures`, a
 * plain scan otherwise.
 */
export function createFixtureListLookup(getList: () => readonly Fixture[], store: Partial<FixtureIndexSource>): FixtureListLookup {
  return {
    byId(id) {
      const list = getList();
      return isLiveFixtureList(store, list) ? (store as FixtureIndexSource).getFixtureById(id) : list.find(f => f.id === id);
    },
    byStringId(key) {
      const list = getList();
      if (isLiveFixtureList(store, list)) return liveFixtureByStringId(store as FixtureIndexSource, key);
      const text = String(key);
      return list.find(f => String(f.id) === text);
    },
    firstIn(ids) {
      const list = getList();
      return isLiveFixtureList(store, list) ? firstLiveFixtureIn(store as FixtureIndexSource, ids) : list.find(f => ids.has(f.id));
    },
  };
}

/**
 * id → first fixture of `list` for about `lookups` calls (`createIdLookup`
 * semantics): the store's index for the live list, else `createIdLookup`.
 */
export function createLiveIdLookup(list: readonly Fixture[], store: Partial<FixtureIndexSource>, lookups: number): (id: FixtureId) => Fixture | undefined {
  if (isLiveFixtureList(store, list)) {
    const live = store as FixtureIndexSource;
    return id => live.getFixtureById(id);
  }
  return createIdLookup(list, lookups);
}

/**
 * First live fixture (list order) whose id is in `ids`, O(|ids|); the same
 * answer as `flatFixtures.find(f => ids.has(f.id))`: per id the first
 * fixture carrying it, the earliest of those wins.
 */
export function firstLiveFixtureIn(store: FixtureIndexSource, ids: Iterable<FixtureId>): Fixture | undefined {
  let best: Fixture | undefined;
  let bestIndex = Infinity;
  for (const id of ids) {
    const f = store.getFixtureById(id);
    if (!f) continue;
    const i = store.fixtureIndexOf(f);
    if (i >= 0 && i < bestIndex) {
      best = f;
      bestIndex = i;
    }
  }
  return best;
}

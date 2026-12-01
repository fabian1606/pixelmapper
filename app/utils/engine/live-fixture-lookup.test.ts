/**
 * The store-index lookups answer exactly like the scans they replace:
 * first match for duplicate ids, `String(id)` matching across string and
 * number ids, missing ids, and plain scans for lists that are not the live
 * flat list.
 */
import { describe, expect, it } from 'vitest';
import { FixtureIndex } from '~/stores/engine-sync/fixture-index';
import { Fixture } from '~/utils/engine/core/fixture';
import { seededRandom } from '~/utils/engine/perf-test-helpers';
import {
  createFixtureListLookup,
  createLiveIdLookup,
  firstLiveFixtureIn,
  liveFixtureByStringId,
  type FixtureIndexSource,
} from './live-fixture-lookup';

/** Fake engine store over `list`, backed by the store's real `FixtureIndex`. */
function storeOver(list: Fixture[]): FixtureIndexSource {
  const index = new FixtureIndex();
  return {
    flatFixtures: list,
    getFixtureById: (id) => { index.update(list); return index.byId(id); },
    fixtureIndexOf: (f) => { index.update(list); return index.indexOf(f); },
  };
}

/** Ids drawn from a small pool so duplicates and string/number twins are common. */
const ID_POOL: (string | number)[] = ['1', 1, '2', 2, '01', 'a', 'b', 3, '3', '1e3', 1000, '-0', 0, 'NaN', ''];

/** A random list whose ids come from `ID_POOL` (duplicates intended). */
function randomList(r: () => number, n: number): Fixture[] {
  return Array.from({ length: n }, () => new Fixture(ID_POOL[Math.floor(r() * ID_POOL.length)]!));
}

describe('live fixture lookups', () => {
  it('liveFixtureByStringId equals the String(id) scan (first match)', () => {
    const r = seededRandom(3);
    for (let round = 0; round < 200; round++) {
      const list = randomList(r, Math.floor(r() * 12));
      const store = storeOver(list);
      for (const key of [...ID_POOL, 'missing', 99]) {
        expect(liveFixtureByStringId(store, key)).toBe(list.find(f => String(f.id) === String(key)));
      }
    }
  });

  it('list lookups equal the scans on the live list and on other lists', () => {
    const r = seededRandom(5);
    for (let round = 0; round < 200; round++) {
      const live = randomList(r, Math.floor(r() * 12));
      const other = randomList(r, Math.floor(r() * 12));
      const store = storeOver(live);
      for (const list of [live, other]) {
        const lookup = createFixtureListLookup(() => list, store);
        for (const id of [...ID_POOL, 'missing']) {
          expect(lookup.byId(id)).toBe(list.find(f => f.id === id));
          expect(lookup.byStringId(id)).toBe(list.find(f => String(f.id) === String(id)));
          expect(createLiveIdLookup(list, store, 1)(id)).toBe(list.find(f => f.id === id));
          expect(createLiveIdLookup(list, store, 100)(id)).toBe(list.find(f => f.id === id));
        }
        const ids = new Set(ID_POOL.filter(() => r() < 0.3));
        expect(lookup.firstIn(ids)).toBe(list.find(f => ids.has(f.id)));
      }
    }
  });

  it('firstLiveFixtureIn equals `find(f => ids.has(f.id))`', () => {
    const r = seededRandom(7);
    for (let round = 0; round < 200; round++) {
      const list = randomList(r, Math.floor(r() * 15));
      const ids = new Set<string | number>([...ID_POOL.filter(() => r() < 0.25), 'missing']);
      expect(firstLiveFixtureIn(storeOver(list), ids)).toBe(list.find(f => ids.has(f.id)));
    }
  });

  it('falls back to scans when the store has no live list (mocked stores)', () => {
    const list = [new Fixture('a'), new Fixture('a')];
    const lookup = createFixtureListLookup(() => list, {});
    expect(lookup.byId('a')).toBe(list[0]);
    expect(lookup.byStringId('a')).toBe(list[0]);
    expect(createLiveIdLookup(list, {}, 1)('a')).toBe(list[0]);
  });

  it('follows a new live list array (the computed is replaced on tree changes)', () => {
    const a = new Fixture('x');
    const b = new Fixture('x');
    let list = [a];
    const index = new FixtureIndex();
    const store = {
      get flatFixtures() { return list; },
      getFixtureById: (id: string | number) => { index.update(list); return index.byId(id); },
      fixtureIndexOf: (f: Fixture) => { index.update(list); return index.indexOf(f); },
    };
    const lookup = createFixtureListLookup(() => store.flatFixtures, store);
    expect(lookup.byId('x')).toBe(a);
    list = [b, a];
    expect(lookup.byId('x')).toBe(b);
    expect(lookup.byStringId('x')).toBe(b);
  });
});

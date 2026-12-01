// @vitest-environment node
/** Patch-order sort equals the reference comparator sort (stable). */
import { describe, expect, it } from 'vitest';
import { sortByPatchAddress } from './sort-by-address';

interface Item { id: number; universe: number; localAddress: number }

const reference = (items: Item[]) =>
  [...items].sort((a, b) => (a.universe !== b.universe ? a.universe - b.universe : a.localAddress - b.localAddress));

describe('sortByPatchAddress', () => {
  it('matches the comparator sort incl. ties (stable)', () => {
    let seed = 3;
    const rnd = (k: number) => (seed = (seed * 16807) % 2147483647) % k;
    const items: Item[] = Array.from({ length: 5000 }, (_, id) => ({ id, universe: 1 + rnd(20), localAddress: 1 + rnd(512) }));
    expect(sortByPatchAddress(items).map((i) => i.id)).toEqual(reference(items).map((i) => i.id));
  });

  it('returns a copy of already sorted input', () => {
    const items: Item[] = [{ id: 1, universe: 1, localAddress: 1 }, { id: 2, universe: 1, localAddress: 1 }, { id: 3, universe: 2, localAddress: 1 }];
    const out = sortByPatchAddress(items);
    expect(out).toEqual(items);
    expect(out).not.toBe(items);
  });

  it('falls back for non-integer or huge values', () => {
    const items: Item[] = [
      { id: 1, universe: 2.5, localAddress: 1 },
      { id: 2, universe: 1, localAddress: 1e15 },
      { id: 3, universe: 1, localAddress: -4 },
      { id: 4, universe: 2.5, localAddress: 0 },
    ];
    expect(sortByPatchAddress(items).map((i) => i.id)).toEqual(reference(items).map((i) => i.id));
  });

  it('handles empty input', () => {
    expect(sortByPatchAddress([])).toEqual([]);
  });
});

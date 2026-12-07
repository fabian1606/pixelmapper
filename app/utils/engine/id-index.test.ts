// @vitest-environment node
/**
 * The lookup indexes must answer exactly like the scans they replace
 * (`find` → first item per id, `indexOf` → first position), including
 * duplicate ids, missing ids and mixed string / number ids.
 */
import { describe, expect, it } from 'vitest';
import { createIdLookup, indexById, indexPositions } from './id-index';
import { linearBudgetMs, seededRandom, timeMs } from './perf-test-helpers';

/** Items with colliding ids drawn from a small pool. */
function randomItems(r: () => number, n: number) {
  return Array.from({ length: n }, (_, i) => {
    const raw = Math.floor(r() * n);
    return { id: r() < 0.5 ? raw : String(raw), seq: i };
  });
}

describe('id-index', () => {
  it('indexById / createIdLookup equal find (first match)', () => {
    const r = seededRandom(5);
    for (let round = 0; round < 200; round++) {
      const items = randomItems(r, 1 + Math.floor(r() * 40));
      const map = indexById(items);
      const few = createIdLookup(items, 3);
      const many = createIdLookup(items, 100);
      for (let q = 0; q < 50; q++) {
        const raw = Math.floor(r() * 50);
        const id = r() < 0.5 ? raw : String(raw);
        const want = items.find(x => x.id === id);
        expect(map.get(id)).toBe(want);
        expect(few(id)).toBe(want);
        expect(many(id)).toBe(want);
      }
    }
  }, 120_000);

  it('indexPositions equals indexOf (first position), optionally restricted', () => {
    const r = seededRandom(6);
    for (let round = 0; round < 200; round++) {
      const pool = Array.from({ length: 10 }, (_, i) => ({ i }));
      const list = Array.from({ length: Math.floor(r() * 30) }, () => pool[Math.floor(r() * pool.length)]!);
      const only = new Set(pool.filter(() => r() < 0.5));
      const all = indexPositions(list);
      const some = indexPositions(list, only);
      for (const item of pool) {
        expect(all.get(item) ?? -1).toBe(list.indexOf(item));
        expect(some.get(item) ?? -1).toBe(only.has(item) ? list.indexOf(item) : -1);
      }
    }
  }, 120_000);

  it('resolves 100k lookups in 100k items in linear time', () => {
    const items = Array.from({ length: 100_000 }, (_, i) => ({ id: `f${i}` }));
    const lookup = createIdLookup(items, items.length);
    const ms = timeMs(() => { for (let i = 0; i < 100_000; i++) lookup(`f${99_999 - i}`); });
    expect(ms).toBeLessThan(linearBudgetMs(items.length));
  }, 120_000);
});

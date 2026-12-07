// @vitest-environment node
/** Row-number candidates must contain the widest number of 1…n. */
import { describe, expect, it } from 'vitest';
import { indexColumnCandidates } from './index-column-candidates';

/** Additive width of a digit string. */
const widthOf = (s: string, dw: number[]) => [...s].reduce((a, c) => a + dw[Number(c)]!, 0);

describe('indexColumnCandidates', () => {
  it('contains the widest number for random proportional digit widths', () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (let trial = 0; trial < 40; trial++) {
      const dw = Array.from({ length: 10 }, () => 5 + Math.round(rnd() * 40) / 10);
      const n = 1 + Math.floor(rnd() ** 2 * 30000);
      let best = 0;
      for (let i = 1; i <= n; i++) best = Math.max(best, widthOf(String(i), dw));
      const cands = indexColumnCandidates(n, (d) => dw[d]!);
      expect(Math.max(...cands.map((c) => widthOf(c, dw)))).toBe(best);
      for (const c of cands) expect(Number(c)).toBeLessThanOrEqual(n);
      expect(cands.length).toBeLessThanOrEqual(10 * String(n).length + 2);
    }
  });

  it('applies the prefix and handles tiny counts', () => {
    expect(indexColumnCandidates(0, () => 1)).toEqual([]);
    expect(indexColumnCandidates(1, () => 1, '#')).toEqual(['#1']);
  });
});

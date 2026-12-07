import { describe, expect, it } from 'vitest';
import { seededRandom } from './perf-test-helpers';
import { pushUnique } from './alignment-guides';

/**
 * `pushUnique` with its cell index (long rows of aligned fixtures) keeps
 * exactly the points the plain scan keeps, and stays linear in the row.
 */

/** The former plain scan. */
function reference(arr: number[][], pts: number[][], eps: number): void {
  outer: for (const p of pts) {
    for (const q of arr) {
      let same = true;
      for (let i = 0; i < p.length; i++) if (Math.abs(p[i]! - q[i]!) > eps + 1e-9) { same = false; break; }
      if (same) continue outer;
    }
    arr.push(p);
  }
}

describe('pushUnique', () => {
  it('keeps the same points as the plain scan (random rows, near-tolerance pairs, 2D / 3D)', () => {
    const rnd = seededRandom(9);
    for (let round = 0; round < 200; round++) {
      const dims = round % 2 ? 3 : 2;
      const eps = [0, 0.5, 2, 1e-6][round % 4]!;
      const a: number[][] = [];
      const b: number[][] = [];
      for (let k = 0; k < 6; k++) {
        const pts: number[][] = [];
        const n = Math.floor(rnd() * 40);
        for (let i = 0; i < n; i++) {
          const base = Array.from({ length: dims }, () => Math.round(rnd() * 20) * (eps || 1));
          // Some points exactly at / just beyond the tolerance of another one.
          if (pts.length && rnd() < 0.3) pts.push(pts[pts.length - 1]!.map(v => v + (rnd() < 0.5 ? eps : eps + 2e-9) * (rnd() < 0.5 ? 1 : -1)));
          else pts.push(base);
        }
        pushUnique(a, pts, eps);
        reference(b, pts, eps);
      }
      expect(a).toEqual(b);
    }
  });

  it('a row of 2,000 aligned points costs far below the quadratic scan', () => {
    const pts = Array.from({ length: 2000 }, (_, i) => [i * 3, 100]);
    let t = performance.now();
    const ref: number[][] = [];
    reference(ref, pts, 0.5);
    const slow = performance.now() - t;
    t = performance.now();
    const fast: number[][] = [];
    pushUnique(fast, pts, 0.5);
    expect(fast).toEqual(ref);
    expect(performance.now() - t).toBeLessThan(Math.max(slow / 3, 5));
  });
});

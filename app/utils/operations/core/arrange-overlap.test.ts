// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { closePairs, createFarFromAll, type PlanarPoint } from './arrange-overlap';

/**
 * Grid-bucketed `fixtures.arrange` verify checks against the former O(n²)
 * loops (kept below as the reference): same pairs in the same order, same
 * "off the targets" answers, including clustered, boundary, NaN and
 * infinite coordinates; plus a scaling check at 100k points.
 */

// ── Reference (old) implementations ─────────────

/** Old stacked-pair loop of `fixtures.arrange` verify. */
function oldPairs(placed: readonly PlanarPoint[], sameSpot: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let i = 0; i < placed.length; i++) {
    for (let j = i + 1; j < placed.length; j++) {
      const a = placed[i]!;
      const b = placed[j]!;
      if (Math.hypot(a.x - b.x, a.y - b.y) >= sameSpot) continue;
      out.push([i, j]);
    }
  }
  return out;
}

/** Old grid/distribute/align branch of `distanceFromShape`, compared with EPS. */
function oldFar(p: PlanarPoint, targets: readonly PlanarPoint[], eps: number): boolean {
  return Math.min(...targets.map(t => Math.hypot(p.x - t.x, p.y - t.y))) > eps;
}

// ── Random data ─────────────────────────────────

/** Deterministic PRNG (mulberry32). */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Random points clustered around a few centres at distances near `d`. */
function randomPoints(r: () => number, n: number, d: number, special: boolean): PlanarPoint[] {
  const centres = Array.from({ length: 1 + Math.floor(r() * 4) }, () => ({ x: r(), y: r() }));
  return Array.from({ length: n }, () => {
    if (special && r() < 0.05) return pickSpecial(r);
    const c = centres[Math.floor(r() * centres.length)]!;
    // Offsets of 0, exactly d, just under / over d, and a few cells away.
    const k = [0, d, d * 0.999999, d * 1.000001, d * 0.5, d * 2.5, d * 1.9999][Math.floor(r() * 7)]!;
    const angle = [0, Math.PI / 2, Math.PI / 4, r() * Math.PI * 2][Math.floor(r() * 4)]!;
    return { x: c.x + Math.cos(angle) * k * (r() < 0.5 ? 1 : -1), y: c.y + Math.sin(angle) * k };
  });
}

/** Non-finite / huge coordinates (exercise the exact fallback). */
function pickSpecial(r: () => number): PlanarPoint {
  const v = [Number.NaN, Infinity, -Infinity, 1e300, 0][Math.floor(r() * 5)]!;
  return r() < 0.5 ? { x: v, y: 0.5 } : { x: 0.5, y: v };
}

// ── Tests ───────────────────────────────────────

describe('arrange verify geometry', () => {
  it('closePairs equals the nested loop', () => {
    for (let seed = 1; seed <= 1500; seed++) {
      const r = rng(seed);
      const d = [1e-4, 1e-6, 0.05][seed % 3]!;
      const pts = randomPoints(r, Math.floor(r() * 40), d, seed % 4 === 0);
      expect(closePairs(pts, d), `seed ${seed}`).toEqual(oldPairs(pts, d));
    }
  });

  it('createFarFromAll equals Math.min over all targets', () => {
    for (let seed = 1; seed <= 1500; seed++) {
      const r = rng(seed * 13);
      const eps = [1e-6, 1e-4][seed % 2]!;
      const targets = randomPoints(r, Math.floor(r() * 30), eps, seed % 5 === 0);
      const queries = [...randomPoints(r, 10, eps, seed % 3 === 0), ...targets];
      const far = createFarFromAll(targets, eps);
      for (const q of queries) expect(far(q), `seed ${seed}`).toBe(oldFar(q, targets, eps));
    }
  });

  it('scales linearly at 100k points', () => {
    const n = 100_000;
    const side = Math.ceil(Math.sqrt(n));
    const pts = Array.from({ length: n }, (_, i) => ({ x: (i % side) / side, y: Math.floor(i / side) / side }));
    // Two stacked pairs so the result is not empty.
    pts[10] = { ...pts[11]! };
    pts[n - 1] = { ...pts[0]! };
    let t0 = performance.now();
    const pairs = closePairs(pts, 1e-4);
    const far = createFarFromAll(pts, 1e-6);
    const offCount = pts.filter(p => far(p)).length;
    const tNew = performance.now() - t0;
    // Old loops on 1/10 of the points (quadratic: ~100× more at full size).
    const small = pts.slice(0, n / 10);
    t0 = performance.now();
    oldPairs(small, 1e-4);
    for (const p of small.slice(0, 2000)) oldFar(p, small, 1e-6);
    const tOld = performance.now() - t0;
    console.info(`[arrange verify 100k] new ${tNew.toFixed(0)} ms; old on 10k points (pairs) + 2k distance queries ${tOld.toFixed(0)} ms`);
    expect(pairs).toEqual([[0, n - 1], [10, 11]]);
    expect(offCount).toBe(0);
    expect(tNew).toBeLessThan(10_000);
  }, 60_000);
});

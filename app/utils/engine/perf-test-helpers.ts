/**
 * Shared helpers for the scaling / equivalence tests of the editing paths
 * (not a test file itself): synthetic projects and a tiny timer.
 *
 * Scaling tests use 100k fixtures (≈ the 333k-fixture / 1M-channel target
 * scaled down) or 2,000 groups × 170 heads, and assert generous time limits
 * that a linear path meets easily while a quadratic one cannot.
 */
import { toRaw } from 'vue';
import { Fixture } from './core/fixture';
import { FixtureGroup, type SceneNode } from './core/group';

/**
 * `n` DRGB fixtures with ids `${prefix}${i}` at distinct positions. With
 * `plain`, chaser configs are the raw objects instead of reactive proxies:
 * same data and algorithms, without the proxy constant factor that would
 * drown the asymptotic difference a scaling test looks for.
 */
export function makeFixtures(n: number, prefix = 'f', plain = false): Fixture[] {
  const out: Fixture[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const f = Fixture.createRGBFixture(`${prefix}${i}`);
    if (plain) for (const ch of f.channels) ch.chaserConfig = toRaw(ch.chaserConfig);
    f.name = `Fixture ${i}`;
    f.fixturePosition = { x: (i % 1000) / 1000, y: Math.floor(i / 1000) / 1000 };
    f.startAddress = 1 + i * 4;
    out[i] = f;
  }
  return out;
}

/** `groups` groups of `perGroup` fixtures each (strips with heads). */
export function makeGroupedScene(groups: number, perGroup: number): { root: SceneNode[]; fixtures: Fixture[]; groups: FixtureGroup[] } {
  const fixtures = makeFixtures(groups * perGroup);
  const list: FixtureGroup[] = [];
  for (let g = 0; g < groups; g++) {
    const group = new FixtureGroup(`g${g}`, `Strip ${g}`);
    for (let h = 0; h < perGroup; h++) group.addChild(fixtures[g * perGroup + h]!);
    list.push(group);
  }
  return { root: [...list], fixtures, groups: list };
}

/** Runs `fn` once and returns its duration in ms. */
export function timeMs(fn: () => void): number {
  const t0 = performance.now();
  fn();
  return performance.now() - t0;
}

/** Deterministic PRNG (mulberry32) for randomized equivalence tests. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Time budget for an O(n) editing path over `n` items on the current
 * machine: 1000× a reference linear pass (an id → object map of `n`
 * objects, best of three), at least two seconds. Shared test machines are
 * often heavily loaded (parallel test workers, other builds); the
 * calibration follows that load, the factor absorbs its swings, and a
 * quadratic path over 100k items (≈ 10⁵× the reference) still fails.
 */
export function linearBudgetMs(n: number): number {
  const items = Array.from({ length: n }, (_, i) => ({ id: `c${i}`, v: i }));
  let best = Infinity;
  for (let k = 0; k < 3; k++) {
    best = Math.min(best, timeMs(() => {
      const map = new Map<string, { id: string; v: number }>();
      for (const item of items) map.set(item.id, item);
    }));
  }
  return Math.max(2_000, best * 1_000);
}

/**
 * `n` channel-less fixtures (id, position, tree / link fields only): for
 * tree and transform scaling tests, where channels only cost memory.
 */
export function makeLightFixtures(n: number, prefix = 'f'): Fixture[] {
  const out: Fixture[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const f = new Fixture(`${prefix}${i}`, []);
    f.fixturePosition = { x: (i % 1000) / 1000, y: Math.floor(i / 1000) / 1000 };
    out[i] = f;
  }
  return out;
}

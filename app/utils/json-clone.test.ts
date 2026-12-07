// @vitest-environment node
/**
 * `jsonRoundTrip` must equal `JSON.parse(JSON.stringify(x))` exactly
 * (structure, key order, dropped / nulled values) and stay cheap per channel.
 */
import { describe, expect, it } from 'vitest';
import { reactive } from 'vue';
import { jsonRoundTrip } from './json-clone';
import { linearBudgetMs } from './engine/perf-test-helpers';

/** Reference: the string round trip it replaces. */
const roundTrip = (v: unknown) => JSON.parse(JSON.stringify(v));

/** Deterministic PRNG (mulberry32) for the randomized cases. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Random JSON-ish value including the awkward cases (NaN, -0, undefined, Date…). */
function randomValue(r: () => number, depth: number): unknown {
  const pick = Math.floor(r() * (depth > 3 ? 9 : 12));
  switch (pick) {
    case 0: return Math.floor(r() * 512);
    case 1: return r() < 0.5 ? -0 : r() * 1e6 - 5e5;
    case 2: return [NaN, Infinity, -Infinity][Math.floor(r() * 3)];
    case 3: return r() < 0.5;
    case 4: return `s${Math.floor(r() * 100)}`;
    case 5: return null;
    case 6: return undefined;
    case 7: return () => 1;
    case 8: return new Date(Math.floor(r() * 1e12));
    case 9: case 10: {
      const n = Math.floor(r() * 5);
      return Array.from({ length: n }, () => randomValue(r, depth + 1));
    }
    default: {
      const o: Record<string, unknown> = {};
      const n = Math.floor(r() * 5);
      for (let i = 0; i < n; i++) o[r() < 0.2 ? String(i) : `k${Math.floor(r() * 10)}`] = randomValue(r, depth + 1);
      return o;
    }
  }
}

/** Typical channel chaser config (the hot-path input). */
function chaserConfig(i: number) {
  return reactive({
    stepValues: [i % 256, (i * 7) % 256],
    stepsCount: 2,
    activeEditStep: 0,
    isPlaying: false,
    stepDuration: { mode: 'beat', timeMs: 500, beatValue: 1, beatOffset: 0 },
    fadeDuration: { mode: 'time', timeMs: 0, beatValue: 0, beatOffset: 0 },
    stepLengths: undefined as number[] | undefined,
    playback: 'loop',
  });
}

describe('jsonRoundTrip', () => {
  it('equals the JSON round trip on random values (incl. key order)', () => {
    const r = rng(42);
    for (let i = 0; i < 5000; i++) {
      const v = { root: randomValue(r, 0) };
      const a = jsonRoundTrip(v);
      const b = roundTrip(v);
      expect(JSON.stringify(a)).toBe(JSON.stringify(b));
      expect(a).toStrictEqual(b);
    }
  });

  it('handles the special cases like JSON', () => {
    expect(Object.is(jsonRoundTrip(-0), 0)).toBe(true);
    expect(jsonRoundTrip([undefined, () => 1, Symbol('x')])).toEqual([null, null, null]);
    expect(jsonRoundTrip({ a: undefined, b: 1 })).toStrictEqual({ b: 1 });
    expect(jsonRoundTrip(new Map([[1, 2]]))).toStrictEqual({});
    expect(jsonRoundTrip(Object(5))).toBe(5);
    const proto = JSON.parse('{"__proto__": {"x": 1}}');
    expect(jsonRoundTrip(proto)).toStrictEqual(roundTrip(proto));
    expect(Object.getPrototypeOf(jsonRoundTrip(proto))).toBe(Object.prototype);
    expect(() => jsonRoundTrip(undefined)).toThrow(SyntaxError);
    expect(() => JSON.parse(JSON.stringify(undefined) as unknown as string)).toThrow(SyntaxError);
    expect(() => jsonRoundTrip(10n)).toThrow(TypeError);
  });

  it('equals the round trip on reactive chaser configs', () => {
    for (let i = 0; i < 100; i++) {
      const c = chaserConfig(i);
      expect(jsonRoundTrip(c)).toStrictEqual(roundTrip(c));
    }
  });

  it('clones 100k reactive chaser configs quickly', () => {
    const configs = Array.from({ length: 100_000 }, (_, i) => chaserConfig(i));
    const tRef = performance.now();
    for (const c of configs) roundTrip(c);
    const refMs = performance.now() - tRef;
    const t0 = performance.now();
    for (const c of configs) jsonRoundTrip(c);
    const ms = performance.now() - t0;
    console.info(`[perf] 100k chaser configs: JSON round trip ${refMs.toFixed(1)} ms, jsonRoundTrip ${ms.toFixed(1)} ms`);
    expect(ms).toBeLessThan(linearBudgetMs(configs.length));
  }, 60_000);
});

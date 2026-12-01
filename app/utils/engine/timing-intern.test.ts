/**
 * Shared step / fade timings of loaded channels: equal plain timings become
 * one frozen object (key order and values kept), anything else is left
 * alone, and loading many pixels allocates no timing object per channel.
 */
import { describe, expect, it } from 'vitest';
import { buildScaleProject } from './scale-project';
import { deserializeFixture, serializeFixture } from './serialize';
import { shareChaserTimings, sharedTiming } from './timing-intern';

describe('sharedTiming', () => {
  it('shares equal plain timings as one frozen object with the same JSON', () => {
    const a = { mode: 'beat', timeMs: 1000, beatValue: 0.5, beatOffset: 0 };
    const b = { mode: 'beat', timeMs: 1000, beatValue: 0.5, beatOffset: 0 };
    const sa = sharedTiming(a);
    expect(sharedTiming(b)).toBe(sa);
    expect(Object.isFrozen(sa)).toBe(true);
    expect(JSON.stringify(sa)).toBe(JSON.stringify(a));
  });

  it('leaves other shapes, key orders and unusual numbers alone', () => {
    const extra = { mode: 'beat', timeMs: 1000, beatValue: 1, beatOffset: 0, x: 1 };
    const order = { timeMs: 1000, mode: 'beat', beatValue: 1, beatOffset: 0 };
    const negZero = { mode: 'beat', timeMs: -0, beatValue: 1, beatOffset: 0 };
    for (const t of [extra, order, negZero]) expect(sharedTiming(t)).toBe(t);
    const cfg = { stepDuration: order, fadeDuration: { mode: 'time', timeMs: 5, beatValue: 0, beatOffset: 0 } } as never;
    shareChaserTimings(cfg);
    expect((cfg as { stepDuration: unknown }).stepDuration).toBe(order);
    expect(Object.isFrozen((cfg as { fadeDuration: object }).fadeDuration)).toBe(true);
  });

  it('a loaded pixel project shares its timings (no object per channel) and serializes as before', () => {
    const fixtures = buildScaleProject('pixels', 30_000);
    const loaded = fixtures.map(f => deserializeFixture(serializeFixture(f)));
    const timings = new Set<unknown>();
    for (const f of loaded) for (const c of f.channels) { timings.add(c.chaserConfig.stepDuration); timings.add(c.chaserConfig.fadeDuration); }
    // 30k channels: a handful of distinct timings, not 60k objects.
    expect(timings.size).toBeLessThan(10);
    for (let i = 0; i < fixtures.length; i += 997) {
      // The chaser configs (what sharing touches) serialize exactly as the originals.
      expect(JSON.stringify(loaded[i]!.channels.map(c => c.chaserConfig))).toBe(JSON.stringify(fixtures[i]!.channels.map(c => c.chaserConfig)));
    }
  });
});

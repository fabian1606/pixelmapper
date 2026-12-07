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

  it('keeps the key order (canonical sorted keys share among themselves) and leaves other shapes alone', () => {
    const sorted = { beatOffset: 0, beatValue: 1, mode: 'beat', timeMs: 1000 };
    const plain = { mode: 'beat', timeMs: 1000, beatValue: 1, beatOffset: 0 };
    const s1 = sharedTiming(sorted);
    expect(sharedTiming({ ...sorted })).toBe(s1);
    expect(sharedTiming(plain)).not.toBe(s1);
    expect(JSON.stringify(s1)).toBe(JSON.stringify(sorted));
    const extra = { mode: 'beat', timeMs: 1000, beatValue: 1, beatOffset: 0, x: 1 };
    const negZero = { mode: 'beat', timeMs: -0, beatValue: 1, beatOffset: 0 };
    for (const t of [extra, negZero]) expect(sharedTiming(t)).toBe(t);
    const cfg = { stepDuration: extra, fadeDuration: { mode: 'time', timeMs: 5, beatValue: 0, beatOffset: 0 } } as never;
    shareChaserTimings(cfg);
    expect((cfg as { stepDuration: unknown }).stepDuration).toBe(extra);
    expect(Object.isFrozen((cfg as { fadeDuration: object }).fadeDuration)).toBe(true);
  });

  it('timings of fixtures loaded from fragments (canonical key order) are shared', async () => {
    const { fragmentOfFixture } = await import('~/utils/sync/snapshot-doc/fixture-fragment');
    const { deserializeDoc } = await import('~/utils/sync/snapshot-doc/doc-deserialize');
    const fixtures = buildScaleProject('pixels', 3000);
    const nodes = fixtures.map(f => fragmentOfFixture(f));
    const loaded = deserializeDoc({ head: { schemaVersion: 3 } as never, nodes }).sceneNodes as unknown as typeof fixtures;
    const timings = new Set<unknown>();
    for (const f of loaded) for (const c of f.channels) { timings.add(c.chaserConfig.stepDuration); timings.add(c.chaserConfig.fadeDuration); }
    expect(timings.size).toBeLessThan(10);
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

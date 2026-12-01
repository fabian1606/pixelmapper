/**
 * Fixture scope views: re-projected on every model tick, but the channel
 * and beam views are reused while every one of them is unchanged (a drag
 * moves the fixture only), and rebuilt as soon as any field differs.
 */
import { describe, expect, it } from 'vitest';
import { makeFixtures, timeMs } from '~/utils/engine/perf-test-helpers';
import { makeBarFixture } from '~/utils/operations/test-utils';
import { channelView, fixtureView } from './scope-views';

describe('fixtureView channel reuse', () => {
  it('reuses channels and beams across a move, rebuilds on any channel change', () => {
    const f = makeFixtures(1)[0]!;
    const first = fixtureView(f);
    f.fixturePosition = { x: 0.9, y: 0.1 };
    const moved = fixtureView(f);
    expect(moved.position).toEqual({ x: 0.9, y: 0.1 });
    expect(moved.channels).toBe(first.channels);
    expect(moved.beams).toBe(first.beams);
    // A value, a range, a patch change: new channel views equal to fresh projections.
    f.channels[0]!.chaserConfig.stepValues = [77];
    const valued = fixtureView(f);
    expect(valued.channels).not.toBe(first.channels);
    expect(valued.channels[0]!.value).toBe(77);
    f.channels[1]!.rangeMax = 100;
    const ranged = fixtureView(f);
    expect(ranged.channels[1]!.rangeMax).toBe(100);
    f.startAddress = 300;
    const patched = fixtureView(f);
    expect(patched.channels.map(c => c.dmxAddress)).toEqual(f.channels.map((_, i) => channelView(f, i).dmxAddress));
    expect(patched.channels).toEqual(f.channels.map((_, i) => channelView(f, i)));
  });

  it('a moved 500-channel strip re-projects without new channel views (scaling)', () => {
    const f = makeBarFixture('strip', 0.5, 0.5, 0, 170);
    const first = fixtureView(f);
    let warm = Infinity;
    for (let r = 0; r < 5; r++) {
      f.fixturePosition = { x: 0.1 + r / 100, y: 0.5 };
      warm = Math.min(warm, timeMs(() => { expect(fixtureView(f).channels).toBe(first.channels); }));
    }
    const cold = timeMs(() => { for (let i = 0; i < 20; i++) f.channels.map((_, k) => channelView(f, k)); }) / 20;
    expect(warm).toBeLessThan(Math.max(cold, 1));
  });
});

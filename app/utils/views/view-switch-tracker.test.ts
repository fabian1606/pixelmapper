/**
 * `ViewSwitchTracker`: the view-switch answer updated from the changed
 * fixtures equals `needsViewSwitch` over the whole list after every change
 * (heights, tilt / roll, extremes moving in and out, unknown changes, list
 * changes), and a drag frame costs the moved fixtures (no full pass).
 */
import { describe, expect, it } from 'vitest';
import { seededRandom } from '~/utils/engine/perf-test-helpers';
import { makeBarFixture } from '~/utils/operations/test-utils';
import { needsViewSwitch, ViewSwitchTracker } from './needs-view-switch';

describe('ViewSwitchTracker', () => {
  it('equals needsViewSwitch after random changes', () => {
    const rnd = seededRandom(3);
    const fixtures = Array.from({ length: 200 }, (_, i) => makeBarFixture(`f${i}`, (i % 20) / 20, Math.floor(i / 20) / 10, 0, 2));
    const tracker = new ViewSwitchTracker();
    let list = fixtures.slice();
    expect(tracker.update(list, false, null)).toBe(needsViewSwitch(list));
    for (let step = 0; step < 400; step++) {
      const f = list[Math.floor(rnd() * list.length)]!;
      const r = rnd();
      let same = true;
      let changed: typeof list | null = [f];
      if (r < 0.35) f.positionZ = rnd() < 0.5 ? 0 : rnd() * 0.2;
      else if (r < 0.5) f.tiltX = rnd() < 0.7 ? 0 : 30;
      else if (r < 0.6) f.rollZ = rnd() < 0.7 ? 0 : -20;
      else if (r < 0.8) f.fixturePosition = { x: rnd(), y: rnd() };
      else if (r < 0.85) { f.positionZ = rnd(); changed = null; }
      else if (r < 0.9) { list = list.filter(x => x !== f); same = false; }
      else changed = [];
      expect(tracker.update(list, same, changed), `step ${step}`).toBe(needsViewSwitch(list));
    }
  });

  it('a drag frame costs the moved fixtures, not a pass over the list (100k fixtures)', () => {
    const fixtures = Array.from({ length: 100_000 }, (_, i) => makeBarFixture(`f${i}`, (i % 400) / 400, Math.floor(i / 400) / 250));
    const tracker = new ViewSwitchTracker();
    tracker.update(fixtures, false, null);
    const passes = tracker.fullPasses;
    let worst = 0;
    for (let r = 0; r < 20; r++) {
      const f = fixtures[r * 3000]!;
      f.fixturePosition = { x: (r % 10) / 10, y: 0.5 };
      const t = performance.now();
      expect(tracker.update(fixtures, true, [f])).toBe(false);
      worst = Math.max(worst, performance.now() - t);
    }
    expect(tracker.fullPasses).toBe(passes);
    // A full pass over 100k fixtures is ~10–40 ms; a frame: the moved fixture + 256 scrubbed.
    expect(worst).toBeLessThan(5);
  });
});

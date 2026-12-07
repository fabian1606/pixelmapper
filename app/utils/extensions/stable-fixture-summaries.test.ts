/**
 * Project scope fixture list: kept (same array) while no summary field
 * changed, so a drag (model tick per frame) neither rebuilds nor re-freezes
 * the list of every fixture; any summary change yields a new list.
 */
import { describe, expect, it } from 'vitest';
import { makeFixtures, timeMs } from '~/utils/engine/perf-test-helpers';
import { fixtureSummaries, stableFixtureSummaries } from './scope-views';

describe('stableFixtureSummaries', () => {
  it('keeps the previous list until a summary field changes', () => {
    const fixtures = makeFixtures(3);
    const first = stableFixtureSummaries(fixtures, undefined);
    expect(first).toEqual(fixtureSummaries(fixtures));
    // Positions are not part of a summary.
    fixtures[1]!.fixturePosition = { x: 0.9, y: 0.9 };
    expect(stableFixtureSummaries(fixtures, first)).toBe(first);
    fixtures[1]!.name = 'Renamed';
    const renamed = stableFixtureSummaries(fixtures, first);
    expect(renamed).not.toBe(first);
    expect(renamed[1]!.name).toBe('Renamed');
    fixtures[2]!.startAddress = 400;
    expect(stableFixtureSummaries(fixtures, renamed)[2]!.startAddress).toBe(400);
    // Extension data mutated in place.
    fixtures[0]!.extensionData = { ext: { a: 1 } };
    const withData = stableFixtureSummaries(fixtures, renamed);
    expect(withData[0]!.extensionData).toEqual({ ext: { a: 1 } });
    fixtures[0]!.extensionData!.ext!.a = 2;
    expect(stableFixtureSummaries(fixtures, withData)[0]!.extensionData).toEqual({ ext: { a: 2 } });
    // Fixture list changes.
    expect(stableFixtureSummaries(fixtures.slice(1), withData)).toHaveLength(2);
  });

  it('an unchanged check allocates no summaries (scaling)', () => {
    const fixtures = makeFixtures(100_000);
    let list = fixtureSummaries(fixtures);
    const buildMs = timeMs(() => { list = fixtureSummaries(fixtures); });
    let keepMs = Infinity;
    for (let k = 0; k < 3; k++) keepMs = Math.min(keepMs, timeMs(() => { expect(stableFixtureSummaries(fixtures, list)).toBe(list); }));
    expect(keepMs).toBeLessThan(Math.max(buildMs, 5));
  });
});

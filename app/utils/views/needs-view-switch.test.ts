/**
 * View cube rule: height spread over all heads, cached per fixture so a
 * drag (layout revision bump per frame, positions only) does not transform
 * every head again.
 */
import { describe, expect, it } from 'vitest';
import { Beam } from '~/utils/engine/core/beam';
import { makeBarFixture } from '~/utils/operations/test-utils';
import { headHeightSpread, needsViewSwitch } from './needs-view-switch';

describe('needsViewSwitch', () => {
  it('follows height, head and orientation changes', () => {
    const a = makeBarFixture('a', 0.2, 0.5);
    const b = makeBarFixture('b', 0.6, 0.5);
    expect(needsViewSwitch([a, b])).toBe(false);
    expect(headHeightSpread([a, b])).toBe(0);
    // Height of one fixture (cached range must not hide it).
    b.positionZ = 0.5;
    expect(headHeightSpread([a, b])).toBeCloseTo(0.5);
    expect(needsViewSwitch([a, b])).toBe(true);
    b.positionZ = 0;
    expect(needsViewSwitch([a, b])).toBe(false);
    // A replaced beam list with a raised head.
    a.beams = [new Beam('b0', 0, 0, 0.5)];
    expect(headHeightSpread([a, b])).toBeGreaterThan(0);
    a.beams = [new Beam('b0', 0, 0, 0)];
    expect(headHeightSpread([a, b])).toBe(0);
    // Tilt.
    a.tiltX = 45;
    expect(needsViewSwitch([a, b])).toBe(true);
  });

  it('a moved fixture costs no head transforms (scaling)', () => {
    // 1,000 fixtures × 170 heads: the second call after an x/y move reuses every range.
    const fixtures = Array.from({ length: 1000 }, (_, i) => makeBarFixture(`f${i}`, (i % 40) / 40, Math.floor(i / 40) / 25, 0, 170));
    let t = performance.now();
    const first = headHeightSpread(fixtures);
    const coldMs = performance.now() - t;
    let warmMs = Infinity;
    for (let r = 0; r < 5; r++) {
      fixtures[3]!.fixturePosition = { x: 0.5 + r / 100, y: 0.5 };
      t = performance.now();
      expect(headHeightSpread(fixtures)).toBe(first);
      warmMs = Math.min(warmMs, performance.now() - t);
    }
    expect(warmMs).toBeLessThan(Math.max(coldMs / 10, 1));
  });
});

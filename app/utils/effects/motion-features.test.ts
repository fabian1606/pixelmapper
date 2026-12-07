// @vitest-environment node
/**
 * Motion feature helpers (`motion-features.ts`): pass applicability, the
 * Fill / Clear edge, the easing curve and its LUT, rotate arms / twist and
 * the expand origin edits. Absent fields must read as today's behaviour.
 */
import { describe, expect, it } from 'vitest';
import { createMotionSegment } from './defaults';
import {
  addOrigin, armsOf, curveLut, curveValue, CURVE_LUT_SIZE, edgeOf, expandOrigins, MAX_ARMS, moveOrigin, originCountOf,
  originModeOf, passOf, pointBounds, removeOrigin, sequenceOf, setOriginMode, twistOf, usesCurve, withEdge,
} from './motion-features';

describe('defaults of absent fields', () => {
  it('read as today: through, 1 arm, no twist, handles, together, 1 origin, enum easing', () => {
    const seg = createMotionSegment('rotate');
    expect(passOf(seg)).toBe('through');
    expect(armsOf(seg)).toBe(1);
    expect(twistOf(seg)).toBe(0);
    expect(originModeOf(seg)).toBe('handles');
    expect(sequenceOf(seg)).toBe('together');
    expect(originCountOf(seg)).toBe(1);
    expect(usesCurve(seg)).toBe(false);
  });

  it('ignores a pass on kinds without one (pattern, pulse)', () => {
    expect(passOf({ kind: 'pattern', pass: 'fill' })).toBe('through');
    expect(passOf({ kind: 'pulse', pass: 'clear' })).toBe('through');
    expect(passOf({ kind: 'expand', pass: 'clear' })).toBe('clear');
  });

  it('clamps arms and count', () => {
    expect(armsOf({ arms: 20 })).toBe(MAX_ARMS);
    expect(armsOf({ arms: 0 })).toBe(1);
    expect(armsOf({ arms: 2.6 })).toBe(3);
    expect(originCountOf({ originCount: 9 })).toBe(5);
  });
});

describe('edge (Fill / Clear)', () => {
  it('is the attack share', () => {
    expect(edgeOf({ attack: 1, hold: 1, release: 2, gap: 0, repeat: 1 })).toBeCloseTo(0.25);
    expect(edgeOf({ attack: 0, hold: 0, release: 0, gap: 0, repeat: 1 })).toBe(0);
  });

  it('sets the attack share and keeps the other parts', () => {
    const env = withEdge({ attack: 0, hold: 1, release: 2, gap: 1, repeat: 3 }, 0.5);
    expect(edgeOf(env)).toBeCloseTo(0.5);
    expect([env.hold, env.release, env.gap, env.repeat]).toEqual([1, 2, 1, 3]);
    // Without hold / release / gap the rest becomes hold.
    expect(withEdge({ attack: 1, hold: 0, release: 0, gap: 0, repeat: 1 }, 0.2)).toEqual({ attack: 0.2, hold: 0.8, release: 0, gap: 0, repeat: 1 });
    expect(edgeOf(withEdge({ attack: 0, hold: 1, release: 0, gap: 0, repeat: 1 }, 2))).toBeCloseTo(0.95);
  });
});

describe('easing curve', () => {
  const pingPong = [{ pos: 0, value: 0 }, { pos: 0.5, value: 1 }, { pos: 1, value: 0 }];

  it('is linear between points and not monotonic', () => {
    expect(curveValue(pingPong, 0.25)).toBeCloseTo(0.5);
    expect(curveValue(pingPong, 0.75)).toBeCloseTo(0.5);
    expect(curveValue([], 0.3)).toBe(0.3);
  });

  it('samples a LUT large enough for crisp steps', () => {
    const steps = [{ pos: 0, value: 0 }, { pos: 0.49, value: 0 }, { pos: 0.5, value: 1 }, { pos: 1, value: 1 }];
    const lut = curveLut(steps);
    expect(lut).toHaveLength(CURVE_LUT_SIZE);
    // The jump spans at most 3 entries.
    expect(lut.filter(v => v > 0.01 && v < 0.99).length).toBeLessThanOrEqual(3);
    expect(lut[0]).toBe(0);
    expect(lut[CURVE_LUT_SIZE - 1]).toBe(1);
  });

  it('is used only with two or more points and not for a pulse', () => {
    expect(usesCurve({ kind: 'travel', curve: pingPong })).toBe(true);
    expect(usesCurve({ kind: 'travel', curve: [{ pos: 0, value: 1 }] })).toBe(false);
    expect(usesCurve({ kind: 'pulse', curve: pingPong })).toBe(false);
  });
});

describe('expand origins', () => {
  const base = createMotionSegment('expand', { origin: { x: 0.1, y: 0.1 } });

  it('adds, moves and removes origins (the first one is `origin`)', () => {
    const two = addOrigin(addOrigin(base, { x: 0.5, y: 0.5 }), { x: 0.9, y: 0.9 });
    expect(expandOrigins(two)).toEqual([{ x: 0.1, y: 0.1 }, { x: 0.5, y: 0.5 }, { x: 0.9, y: 0.9 }]);
    expect(moveOrigin(two, 2, { x: 0.8, y: 0.2 })).toEqual({ origins: [{ x: 0.5, y: 0.5 }, { x: 0.8, y: 0.2 }] });
    expect(moveOrigin(two, 0, { x: 0.3, y: 0.3 })).toEqual({ origin: { x: 0.3, y: 0.3 } });
    expect(moveOrigin(two, 5, { x: 0, y: 0 })).toEqual({});
    // Removing the first origin promotes the next one.
    const removed = removeOrigin(two, 0);
    expect(removed.origin).toEqual({ x: 0.5, y: 0.5 });
    expect(removed.origins).toEqual([{ x: 0.9, y: 0.9 }]);
    // Down to one origin: `origins` disappears (old format), the last one stays.
    const one = removeOrigin(removed, 1);
    expect('origins' in one).toBe(false);
    expect(removeOrigin(one, 0)).toBe(one);
  });

  it('random draws a new seed every time; handles drops it', () => {
    const a = setOriginMode(base, 'random', 7);
    expect([a.originMode, a.originSeed]).toEqual(['random', 7]);
    expect(setOriginMode(a, 'random', 8).originSeed).toBe(8);
    const back = setOriginMode(a, 'handles');
    expect('originMode' in back || 'originSeed' in back).toBe(false);
  });

  it('bounds of the selection', () => {
    expect(pointBounds([{ x: 0.2, y: 0.7 }, { x: 0.6, y: 0.3 }])).toEqual({ x0: 0.2, y0: 0.3, x1: 0.6, y1: 0.7 });
    expect(pointBounds([])).toEqual({ x0: 0, y0: 0, x1: 1, y1: 1 });
  });
});

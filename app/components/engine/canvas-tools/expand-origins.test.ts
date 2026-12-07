/**
 * Several Expand origins (pure part): applicability, extra handles, the
 * add / move / remove patches and the Backspace gate.
 */
import { describe, expect, it } from 'vitest';
import { createMotionSegment } from '~/utils/effects/defaults';
import { addOriginPatch, editsOrigins, extraOriginHandles, isOriginDeleteKey, moveOriginPatch, originCount, removeOriginPatch } from './expand-origins';

/** Expand with two further origins. */
const seg = createMotionSegment('expand', { origin: { x: 0.5, y: 0.5 }, radius: 0.1, origins: [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.8 }] });

describe('expand origins', () => {
  it('only expands in handles mode edit origins', () => {
    expect(editsOrigins(seg)).toBe(true);
    expect(originCount(seg)).toBe(3);
    expect(editsOrigins({ ...seg, originMode: 'random' })).toBe(false);
    expect(originCount(createMotionSegment('travel'))).toBe(0);
  });

  it('numbers the extra handles from 1', () => {
    expect(extraOriginHandles({ extra: [{ x: 1, y: 2 }, { x: 3, y: 4 }] })).toEqual([{ index: 1, x: 1, y: 2 }, { index: 2, x: 3, y: 4 }]);
  });

  it('adds an origin clamped into the world', () => {
    const patch = addOriginPatch(seg, { x: 1.5, y: 0.4 }, 'top');
    expect(patch.origins).toHaveLength(3);
    expect(patch.origins![2]!.x).toBeLessThanOrEqual(1);
    expect(patch.origins![2]!.y).toBeCloseTo(0.4);
  });

  it('moves the main or an extra origin', () => {
    expect(moveOriginPatch(seg, 0, { x: 0.3, y: 0.3 }, 'top')).toEqual({ origin: { x: 0.3, y: 0.3 } });
    expect(moveOriginPatch(seg, 2, { x: 0.6, y: 0.7 }, 'top').origins).toEqual([{ x: 0.2, y: 0.2 }, { x: 0.6, y: 0.7 }]);
  });

  it('removes any origin but keeps the last one', () => {
    expect(removeOriginPatch(seg, 0)).toEqual({ origin: { x: 0.2, y: 0.2 }, origins: [{ x: 0.8, y: 0.8 }] });
    expect(removeOriginPatch(seg, 1)).toEqual({ origin: { x: 0.5, y: 0.5 }, origins: [{ x: 0.8, y: 0.8 }] });
    const single = createMotionSegment('expand', { origin: { x: 0.5, y: 0.5 } });
    expect(removeOriginPatch(single, 0)).toBeNull();
    expect(removeOriginPatch({ ...single, origins: [{ x: 0.1, y: 0.1 }] }, 1)!.origins).toBeUndefined();
  });

  it('takes Backspace / Delete only with a selection and outside focused widgets', () => {
    const root = document.createElement('div');
    const inside = document.createElement('span');
    root.append(inside);
    const input = document.createElement('input');
    const button = document.createElement('button');
    expect(isOriginDeleteKey({ key: 'Backspace', target: document.body }, true, root)).toBe(true);
    expect(isOriginDeleteKey({ key: 'Delete', target: inside }, true, root)).toBe(true);
    expect(isOriginDeleteKey({ key: 'Delete', target: document.body }, false, root)).toBe(false);
    expect(isOriginDeleteKey({ key: 'Backspace', target: input }, true, root)).toBe(false);
    expect(isOriginDeleteKey({ key: 'Backspace', target: button }, true, root)).toBe(false);
    expect(isOriginDeleteKey({ key: 'x', target: document.body }, true, root)).toBe(false);
  });
});

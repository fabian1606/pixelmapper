/**
 * Frame coordinates of the motion features: further expand origins map as
 * points, a rotate's twist (turns per length) inversely to lengths, and
 * segments without the new fields stay without them.
 */
import { describe, expect, it } from 'vitest';
import { createEffect, createMotionSegment } from '~/utils/effects/defaults';
import { createFrameResolver, mapEffect } from './frame';
import { fixture } from './test-helpers';

describe('mapEffect (motion features)', () => {
  // Frame x 0.2 … 0.6, y 0.2 … 0.4: w 0.4, h 0.2, scale 0.4.
  const src = [fixture(1, 0.2, 0.2, []), fixture(2, 0.6, 0.4, [])];

  /** Effect with an expand with two origins and a twisted rotate. */
  function effect() {
    const e = createEffect('intensity', 'motion', [1, 2], 'e');
    e.motion.items = [
      createMotionSegment('expand', { origin: { x: 0.2, y: 0.2 }, origins: [{ x: 0.6, y: 0.4 }, { x: 0.4, y: 0.3 }], radius: 0.2 }),
      createMotionSegment('rotate', { origin: { x: 0.4, y: 0.3 }, twist: 1 }),
      createMotionSegment('travel'),
    ];
    return e;
  }

  it('maps the origins per axis and the twist inversely', () => {
    const e = effect();
    mapEffect(e, createFrameResolver(src), 'to-frame');
    const [expand, rotate, travel] = e.motion.items;
    expect(expand!.origins![0]!.x).toBeCloseTo(1);
    expect(expand!.origins![0]!.y).toBeCloseTo(1);
    expect(expand!.origins![1]!.x).toBeCloseTo(0.5);
    // 1 turn per world unit = 0.4 turns per frame unit (the frame is 0.4 long).
    expect(rotate!.twist).toBeCloseTo(0.4);
    expect('origins' in travel! || 'twist' in travel!).toBe(false);
  });

  it('applies onto another rig (origins follow the rig, the spiral keeps its turns over it)', () => {
    const e = effect();
    mapEffect(e, createFrameResolver(src), 'to-frame');
    // Target twice as large: x 0 … 0.8, y 0 … 0.4 (scale 0.8).
    mapEffect(e, createFrameResolver([fixture(3, 0, 0, []), fixture(4, 0.8, 0.4, [])]), 'from-frame');
    const [expand, rotate] = e.motion.items;
    expect(expand!.origins![0]!.x).toBeCloseTo(0.8);
    expect(expand!.origins![0]!.y).toBeCloseTo(0.4);
    expect(rotate!.twist).toBeCloseTo(0.5);
  });
});

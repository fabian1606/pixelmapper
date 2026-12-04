/**
 * Frame coordinates: bounding boxes, padding of degenerate frames and the
 * mapping of every coordinate field (plan §2.2).
 */
import { describe, expect, it } from 'vitest';
import { createEffect, createMotionSegment, createTexture } from '~/utils/effects/defaults';
import type { StepGradient } from '~/utils/effects/types';
import {
  createFrameResolver,
  frameOfFixtures,
  mapEffect,
  mapGradient,
  MIN_FRAME_SIZE,
  pointFromFrame,
  pointToFrame,
} from './frame';
import { fixture } from './test-helpers';

describe('frameOfFixtures', () => {
  it('is the bounding box of the fixtures', () => {
    const f = frameOfFixtures([fixture(1, 0.2, 0.3, []), fixture(2, 0.6, 0.5, [])]);
    expect(f.x).toBeCloseTo(0.2);
    expect(f.y).toBeCloseTo(0.3);
    expect(f.w).toBeCloseTo(0.4);
    expect(f.h).toBeCloseTo(0.2);
    expect(f.scale).toBeCloseTo(0.4);
  });

  it('pads fixtures in a line to a square around the line', () => {
    const f = frameOfFixtures([fixture(1, 0.2, 0.5, []), fixture(2, 0.8, 0.5, [])]);
    expect(f.w).toBeCloseTo(0.6);
    expect(f.h).toBeCloseTo(0.6);
    expect(f.y + f.h / 2).toBeCloseTo(0.5);
  });

  it('pads a single fixture to the minimum size', () => {
    const f = frameOfFixtures([fixture(1, 0.4, 0.4, [])]);
    expect(f.w).toBe(MIN_FRAME_SIZE);
    expect(f.h).toBe(MIN_FRAME_SIZE);
    const p = pointToFrame(f, { x: 0.4, y: 0.4 });
    expect(p.x).toBeCloseTo(0.5, 12);
    expect(p.y).toBeCloseTo(0.5, 12);
  });

  it('is the unit square without fixtures', () => {
    expect(frameOfFixtures([])).toEqual({ x: 0, y: 0, w: 1, h: 1, scale: 1 });
  });

  it('projects onto the element face (front: v = -z)', () => {
    const a = fixture(1, 0.2, 0.5, []);
    const b = fixture(2, 0.6, 0.5, []);
    (b as { positionZ: number }).positionZ = 0.3;
    const f = frameOfFixtures([a, b], 'front');
    expect(f.y).toBeCloseTo(-0.3);
    expect(f.h).toBeCloseTo(0.3);
  });
});

describe('point mapping', () => {
  it('round-trips', () => {
    const f = frameOfFixtures([fixture(1, 0.1, 0.2, []), fixture(2, 0.5, 0.9, [])]);
    const p = { x: 0.33, y: 0.71 };
    const back = pointFromFrame(f, pointToFrame(f, p));
    expect(back.x).toBeCloseTo(p.x, 12);
    expect(back.y).toBeCloseTo(p.y, 12);
  });
});

describe('mapEffect', () => {
  const src = [fixture(1, 0.2, 0.2, []), fixture(2, 0.6, 0.4, [])];

  /** Effect with one element of every kind of coordinate field. */
  function richEffect() {
    const e = createEffect('color', 'motion', [1, 2], 'e');
    e.motion.items = [
      createMotionSegment('travel', { origin: { x: 0.2, y: 0.3 }, target: { x: 0.6, y: 0.3 }, width: 0.1 }),
      createMotionSegment('expand', { origin: { x: 0.4, y: 0.3 }, radius: 0.2 }),
      createMotionSegment('pattern', {
        pattern: { unit: 'space', order: 'drawn', fold: 2, cell: 0.04, line: { from: { x: 0.2, y: 0.2 }, to: { x: 0.6, y: 0.4 } }, ranks: { 1: 0 } },
      }),
    ];
    e.texture.items = [createTexture('noise', { anchor: 'space', area: { center: { x: 0.4, y: 0.3 }, size: { x: 0.2, y: 0.1 } } })];
    return e;
  }

  it('maps points per axis, lengths by the longer side, area size per axis', () => {
    const e = richEffect();
    mapEffect(e, createFrameResolver(src), 'to-frame');
    const [travel, expand, pattern] = e.motion.items;
    expect(travel!.origin).toEqual({ x: 0, y: expect.closeTo(0.5) });
    expect(travel!.target!.x).toBeCloseTo(1);
    expect(travel!.width).toBeCloseTo(0.25);
    expect(expand!.radius).toBeCloseTo(0.5);
    expect(pattern!.pattern!.cell).toBeCloseTo(0.1);
    expect(pattern!.pattern!.line!.to.x).toBeCloseTo(1);
    expect(pattern!.pattern!.line!.to.y).toBeCloseTo(1);
    expect(pattern!.pattern!.ranks).toBeUndefined();
    const area = e.texture.items[0]!.area!;
    expect(area.center.x).toBeCloseTo(0.5);
    expect(area.size.x).toBeCloseTo(0.5);
    expect(area.size.y).toBeCloseTo(0.5);
  });

  it('round-trips on the same fixtures', () => {
    const before = richEffect();
    const e = richEffect();
    const frames = createFrameResolver(src);
    mapEffect(e, frames, 'to-frame');
    mapEffect(e, frames, 'from-frame');
    expect(e.motion.items[0]!.target!.x).toBeCloseTo(before.motion.items[0]!.target!.x, 12);
    expect(e.motion.items[1]!.radius).toBeCloseTo(before.motion.items[1]!.radius!, 12);
    expect(e.texture.items[0]!.area!.size.y).toBeCloseTo(before.texture.items[0]!.area!.size.y, 12);
  });

  it('maps gradients on their own face', () => {
    const g: Pick<StepGradient, 'from' | 'to' | 'view'> = { from: { x: 0.2, y: 0.2 }, to: { x: 0.6, y: 0.4 } };
    mapGradient(g, createFrameResolver(src), 'to-frame');
    expect(g.from).toEqual({ x: 0, y: 0 });
    expect(g.to.x).toBeCloseTo(1);
    expect(g.to.y).toBeCloseTo(1);
  });
});

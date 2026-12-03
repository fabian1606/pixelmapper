// @vitest-environment node
/** Selection frame: box building, handle positions and the position scaling of a handle drag. */
import { describe, expect, it } from 'vitest';
import {
  emptyBox,
  frameScale,
  growBox,
  handlePoint,
  isBoxValid,
  rotatedHalfExtents,
  scaledFrame,
  scalePoint,
  translatedFrame,
  type SelectionFrame,
} from './selection-frame-geometry';

/** Three fixtures in a column at y 0, 100, 400 (x 50), 20 × 10 px half extents. */
function column(): SelectionFrame {
  const outer = emptyBox();
  const centres = emptyBox();
  for (const y of [0, 100, 400]) {
    growBox(outer, 50, y, 20, 10);
    growBox(centres, 50, y);
  }
  return { outer, centres };
}

describe('frame box', () => {
  it('spans the footprints (outer) and the centres', () => {
    const f = column();
    expect(f.outer).toEqual({ minX: 30, minY: -10, maxX: 70, maxY: 410 });
    expect(f.centres).toEqual({ minX: 50, minY: 0, maxX: 50, maxY: 400 });
    expect(isBoxValid(emptyBox())).toBe(false);
  });

  it('rotated footprints widen the box', () => {
    const { hw, hh } = rotatedHalfExtents(20, 10, 90);
    expect(hw).toBeCloseTo(10);
    expect(hh).toBeCloseTo(20);
    expect(rotatedHalfExtents(20, 10, 0)).toEqual({ hw: 20, hh: 10 });
  });

  it('places handles on corners and edge midpoints', () => {
    const b = { minX: 0, minY: 0, maxX: 100, maxY: 50 };
    expect(handlePoint(b, 'nw')).toEqual({ x: 0, y: 0 });
    expect(handlePoint(b, 'se')).toEqual({ x: 100, y: 50 });
    expect(handlePoint(b, 'n')).toEqual({ x: 50, y: 0 });
    expect(handlePoint(b, 'e')).toEqual({ x: 100, y: 25 });
  });
});

describe('handle drag', () => {
  it('pulling the bottom edge up squeezes the positions towards the top, sizes kept', () => {
    const f = column();
    // Bottom outer edge 410 → 210: the lowest centre goes 400 → 200, the top stays.
    const s = frameScale(f, 's', { x: 999, y: 210 });
    expect(s.sx).toBe(1);
    expect(s.sy).toBeCloseTo(0.5);
    expect(scalePoint({ x: 50, y: 0 }, s)).toEqual({ x: 50, y: 0 });
    expect(scalePoint({ x: 50, y: 100 }, s).y).toBeCloseTo(50);
    expect(scalePoint({ x: 50, y: 400 }, s).y).toBeCloseTo(200);
    // The drawn frame follows the pointer and keeps the footprint margin.
    expect(scaledFrame(f, s).outer.maxY).toBeCloseTo(210);
    expect(scaledFrame(f, s).outer.minY).toBeCloseTo(-10);
  });

  it('pulling the top edge spreads from the bottom', () => {
    const f = column();
    const s = frameScale(f, 'n', { x: 0, y: -210 });
    expect(s.anchor.y).toBe(400);
    expect(scalePoint({ x: 50, y: 0 }, s).y).toBeCloseTo(-200);
    expect(scalePoint({ x: 50, y: 400 }, s).y).toBeCloseTo(400);
  });

  it('an axis without spread does not change (one column, side handle)', () => {
    const s = frameScale(column(), 'e', { x: 500, y: 0 });
    expect(s.sx).toBe(1);
    expect(scalePoint({ x: 50, y: 100 }, s)).toEqual({ x: 50, y: 100 });
  });

  it('never mirrors: dragging past the opposite side stacks the centres on the anchor', () => {
    const s = frameScale(column(), 's', { x: 0, y: -1000 });
    expect(s.sy).toBe(0);
    expect(scalePoint({ x: 50, y: 400 }, s).y).toBe(0);
  });

  it('Alt scales around the centre, Shift keeps the proportions on corners', () => {
    const f: SelectionFrame = { outer: { minX: -10, minY: -10, maxX: 110, maxY: 60 }, centres: { minX: 0, minY: 0, maxX: 100, maxY: 50 } };
    const alt = frameScale(f, 'e', { x: 160, y: 0 }, { fromCentre: true });
    expect(alt.anchor.x).toBe(50);
    expect(alt.sx).toBeCloseTo(2);
    const uni = frameScale(f, 'se', { x: 210, y: 70 }, { uniform: true });
    expect(uni.sx).toBeCloseTo(2);
    expect(uni.sy).toBeCloseTo(2);
  });

  it('a move translates the whole frame', () => {
    const f = translatedFrame(column(), 5, -5);
    expect(f.outer.minX).toBe(35);
    expect(f.centres.maxY).toBe(395);
  });
});

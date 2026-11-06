/**
 * Pattern units on the canvas (plan §4.7): head digits vs. fixture badges,
 * Reassign hits on heads, the space grid with its cell handle, and the
 * shape helpers behind them.
 */
import { describe, expect, it } from 'vitest';
import { cellFromHandle, cellHandlePoint, cellSize, MIN_CELL, shapeCell } from '~/utils/effects/pattern-shapes';
import { createMotionSegment } from '~/utils/effects/defaults';
import { MANY_HEADS, MAX_GRID_LINES, MAX_HEAD_DIGITS, moveLinePatch, nearestHead, patternBadges, screenHeads, spaceGridView } from './pattern-canvas';

/** Identity projection scaled to px (1 unit = 1000 px). */
const project = (p: { x: number; y: number }) => ({ x: p.x * 1000, y: p.y * 1000 });

describe('pattern numbers on the canvas', () => {
  const fixtures = [{ id: 'f0', x: 100, y: 100 }];
  const heads = screenHeads([{ id: 'B', fixturePosition: { x: 0.5, y: 0.5 }, heads: [
    { x: 0.49, y: 0.5, lx: -0.01, ly: 0 }, { x: 0.51, y: 0.5, lx: 0.01, ly: 0 },
  ] }], project);

  it('puts fixture numbers on badges and head numbers on the heads', () => {
    const items = patternBadges({ f0: 1, 'B#0': 1, 'B#1': 2 }, fixtures, heads, null);
    expect(items.find(b => b.id === 'f0')).toMatchObject({ head: false, n: 1 });
    expect(items.find(b => b.id === 'B#1')).toMatchObject({ head: true, x: 510, y: 500, n: 2 });
  });

  it('thins head digits to the line for many heads and drops them for very many', () => {
    const many = Array.from({ length: MANY_HEADS }, (_, i) => ({ key: `h#${i}`, x: i * 10, y: i % 2 ? 0 : 500 }));
    const numbers = Object.fromEntries(many.map(h => [h.key, 1]));
    const line = { start: { x: 0, y: 0 }, end: { x: 5000, y: 0 } };
    expect(patternBadges(numbers, [], many, line).every(b => b.y === 0)).toBe(true);
    const tooMany = Array.from({ length: MAX_HEAD_DIGITS + 1 }, (_, i) => ({ key: `h#${i}`, x: i, y: 0 }));
    expect(patternBadges(Object.fromEntries(tooMany.map(h => [h.key, 1])), [], tooMany, null)).toEqual([]);
  });

  it('a Reassign click hits the nearest head', () => {
    expect(nearestHead(heads, { x: 508, y: 502 })?.key).toBe('B#1');
    expect(nearestHead(heads, { x: 900, y: 900 })).toBeNull();
  });
});

describe('space grid', () => {
  const space = { from: { x: 0.1, y: 0.1 }, to: { x: 0.5, y: 0.1 }, cell: 0.05, shape: 'checker' as const };

  it('places the cell handle one cell along the line', () => {
    const v = spaceGridView(space, project, 1000, { width: 800, height: 600 });
    expect(v.handle!.x).toBeCloseTo(150);
    expect(v.handle!.y).toBeCloseTo(100);
    expect(v.cell).toBe(50);
    expect(v.angle).toBe(0);
    expect(v.steps.length).toBeLessThanOrEqual(MAX_GRID_LINES * 2 + 1);
  });

  it('the move handle sits in the middle and shifts line and grid, keeping cell and shape', () => {
    const v = spaceGridView(space, project, 1000, { width: 800, height: 600 });
    expect(v.move.x).toBeCloseTo(300);
    const seg = createMotionSegment('pattern', { id: 's', pattern: { unit: 'space', shape: 'rings', cell: 0.05, order: 'drawn', fold: 2, line: space } });
    const patch = moveLinePatch(seg, space, { x: 0.3, y: 0.1 }, { x: 0.4, y: 0.3 });
    expect(patch.pattern).toMatchObject({ unit: 'space', shape: 'rings', cell: 0.05 });
    expect(patch.pattern!.line!.from.x).toBeCloseTo(0.2);
    expect(patch.pattern!.line!.from.y).toBeCloseTo(0.3);
    expect(patch.pattern!.line!.to.x).toBeCloseTo(0.6);
    expect(patch.origin).toEqual(patch.pattern!.line!.from);
  });

  it('sectors have one ray per sector and no cell handle', () => {
    const v = spaceGridView({ ...space, shape: 'sectors', sectors: 6 }, project, 1000, { width: 800, height: 600 });
    expect(v.handle).toBeNull();
    expect(v.steps).toEqual([]);
    expect(v.sectorAngles).toEqual([0, 60, 120, 180, 240, 300]);
  });

  it('cell size follows the handle along the line, with a minimum', () => {
    expect(cellFromHandle(space.from, space.to, { x: 0.2, y: 0.3 })).toBeCloseTo(0.1);
    expect(cellFromHandle(space.from, space.to, { x: 0, y: 0.1 })).toBe(MIN_CELL);
    expect(cellHandlePoint(space.from, space.to, 0.1).x).toBeCloseTo(0.2);
    expect(cellSize(undefined, space.from, space.to)).toBeCloseTo(0.1);
  });

  it('cells of each shape', () => {
    const from = { x: 0, y: 0 };
    const to = { x: 1, y: 0 };
    expect(shapeCell('stripes', { x: 0.25, y: 0.9 }, from, to, 0.1)).toBe(2);
    expect(shapeCell('checker', { x: 0.15, y: 0.15 }, from, to, 0.1)).toBe(2);
    expect(shapeCell('diamonds', { x: -0.16, y: 0.16 }, from, to, 0.1)).toBe(3);
    expect(shapeCell('sectors', { x: 0, y: 0.5 }, from, to, 0.1)).toBe(2);
  });
});

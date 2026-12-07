// @vitest-environment node
/**
 * Cell grids (`cells.ts`) and the pattern space shapes built on them
 * (`pattern-shapes.ts` voronoi / hex).
 */
import { describe, expect, it } from 'vitest';
import { cellAt, cellCentersNear, cellHash, fromGrid, HEX_CORNERS, hexAxial, toGrid } from './cells';
import { cellRanks, PATTERN_SHAPES, shapeCell } from './pattern-shapes';

const grid = { origin: { x: 0.2, y: 0.3 }, size: 0.1, angle: Math.PI / 6, seed: 3 };

describe('grid frame', () => {
  it('round-trips world ↔ grid', () => {
    const g = toGrid(grid, { x: 0.47, y: 0.52 });
    const p = fromGrid(grid, g.u, g.v);
    expect(p.x).toBeCloseTo(0.47);
    expect(p.y).toBeCloseTo(0.52);
  });
});

describe('cellAt', () => {
  it('squares: floor in the rotated frame, center in the middle', () => {
    const c = cellAt('squares', { origin: { x: 0, y: 0 }, size: 0.25 }, { x: 0.3, y: 0.6 });
    expect([c.i, c.j, c.key]).toEqual([1, 2, '1:2']);
    expect(c.center.x).toBeCloseTo(0.375);
    expect(c.center.y).toBeCloseTo(0.625);
  });

  it('hex: every point belongs to its nearest center; centers map to themselves', () => {
    for (const p of [{ x: 0.31, y: 0.44 }, { x: 0.05, y: 0.9 }, { x: 0.7, y: 0.12 }]) {
      const c = cellAt('hex', grid, p);
      expect(cellAt('hex', grid, c.center).key).toBe(c.key);
      // No other hex center of the neighbourhood is nearer.
      const d = Math.hypot(p.x - c.center.x, p.y - c.center.y);
      for (const q of cellCentersNear('hex', 40)) {
        const w = fromGrid(grid, q.u, q.v);
        expect(Math.hypot(p.x - w.x, p.y - w.y)).toBeGreaterThanOrEqual(d - 1e-9);
      }
    }
  });

  it('hex axial: neighbours never share (q − r) mod 3', () => {
    const at = (i: number, j: number) => { const a = hexAxial({ i, j }); return ((a.q - a.r) % 3 + 3) % 3; };
    for (const [i, j] of [[0, 0], [3, 1], [-2, -3]] as [number, number][]) {
      const odd = ((j % 2) + 2) % 2;
      const neighbours = [[i - 1, j], [i + 1, j], [i - 1 + odd, j - 1], [i + odd, j - 1], [i - 1 + odd, j + 1], [i + odd, j + 1]];
      for (const [ni, nj] of neighbours) expect(at(ni!, nj!)).not.toBe(at(i, j));
    }
  });

  it('voronoi: same seed = same layout, another seed moves the cells', () => {
    const p = { x: 0.43, y: 0.61 };
    expect(cellAt('voronoi', grid, p)).toEqual(cellAt('voronoi', grid, p));
    const keys = (seed: number) => Array.from({ length: 40 }, (_, k) => cellAt('voronoi', { ...grid, seed }, { x: (k % 8) / 8, y: Math.floor(k / 8) / 5 }).key).join();
    expect(keys(3)).not.toBe(keys(4));
  });

  it('ids are stable hashes', () => {
    expect(cellHash(1, 2)).toBe(cellHash(1, 2));
    expect(cellHash(1, 2)).not.toBe(cellHash(2, 1));
  });

  it('hex corners: a pointy-top hexagon of width 1', () => {
    expect(HEX_CORNERS).toHaveLength(6);
    const us = HEX_CORNERS.map(c => c.u);
    expect(Math.max(...us) - Math.min(...us)).toBeCloseTo(1);
  });
});

describe('pattern space shapes voronoi / hex', () => {
  const from = { x: 0, y: 0.5 };
  const to = { x: 1, y: 0.5 };

  it('are offered after the existing shapes', () => {
    expect(PATTERN_SHAPES.slice(-2)).toEqual(['voronoi', 'hex']);
  });

  it('give every head of one cell the same rank', () => {
    for (const shape of ['voronoi', 'hex'] as const) {
      const a = shapeCell(shape, { x: 0.31, y: 0.52 }, from, to, 0.2);
      expect(shapeCell(shape, { x: 0.31, y: 0.52 }, from, to, 0.2)).toBe(a);
      expect(Number.isInteger(a)).toBe(true);
    }
  });

  it('voronoi orders cells along the line', () => {
    const cells = new Map(Array.from({ length: 9 }, (_, k) => [`h${k}`, shapeCell('voronoi', { x: 0.05 + k * 0.11, y: 0.5 }, from, to, 0.1)] as const));
    const { ranks } = cellRanks(cells);
    expect(ranks.h0).toBe(0);
    expect(ranks.h8!).toBeGreaterThan(ranks.h4!);
  });
});

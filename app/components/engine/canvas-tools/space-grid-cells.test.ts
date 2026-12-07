/**
 * Space grid of the cell shapes `hex` and `voronoi` (`spaceGridView` +
 * `space-grid-cells.ts`): capped cells in the line frame, hexagon outline,
 * the cell-size handle.
 */
import { describe, expect, it } from 'vitest';
import { spaceGridView } from './pattern-canvas';
import { gridCellPoints, hexOutline, MAX_GRID_CELLS } from './space-grid-cells';

/** Identity projection scaled to px (1 unit = 1000 px). */
const project = (p: { x: number; y: number }) => ({ x: p.x * 1000, y: p.y * 1000 });
const viewport = { width: 800, height: 600 };
const line = { from: { x: 0.1, y: 0.1 }, to: { x: 0.5, y: 0.1 }, cell: 0.05 };

describe('space grid cells', () => {
  it('hex: cells around the line start with an outline and the cell handle', () => {
    const v = spaceGridView({ ...line, shape: 'hex' }, project, 1000, viewport);
    expect(v.steps).toEqual([]);
    expect(v.cells.length).toBeGreaterThan(0);
    expect(v.cells.length).toBeLessThanOrEqual(MAX_GRID_CELLS);
    // Nearest first: the origin cell center sits on the line start.
    expect(v.cells[0]).toEqual({ x: 0, y: 0 });
    expect(v.hex.split(' ')).toHaveLength(6);
    expect(v.handle!.x).toBeCloseTo(150);
  });

  it('voronoi: jittered sites, no outline, the cell handle', () => {
    const v = spaceGridView({ ...line, shape: 'voronoi' }, project, 1000, viewport);
    expect(v.cells.length).toBeGreaterThan(0);
    expect(v.hex).toBe('');
    expect(v.handle).not.toBeNull();
    // Same seed = same layout.
    expect(spaceGridView({ ...line, shape: 'voronoi' }, project, 1000, viewport).cells).toEqual(v.cells);
  });

  it('caps tiny cells and draws no cells for line shapes', () => {
    expect(gridCellPoints('hex', 1, 5000).length).toBeLessThanOrEqual(MAX_GRID_CELLS);
    expect(gridCellPoints('voronoi', 0.5, 5000).length).toBeLessThanOrEqual(MAX_GRID_CELLS);
    expect(spaceGridView({ ...line, shape: 'checker' }, project, 1000, viewport).cells).toEqual([]);
  });

  it('hexagon outline has the cell width', () => {
    const xs = hexOutline(100).split(' ').map(p => Number(p.split(',')[0]));
    expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(100, 0);
  });
});

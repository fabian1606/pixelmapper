/**
 * Cells of the faint space grid for the cell shapes `hex` and `voronoi`
 * (pure, used by `spaceGridView` in `pattern-canvas.ts`): cell centers /
 * Voronoi sites in px of the line frame (origin = line start, +x along the
 * line) and the hexagon outline. The layout matches `pattern-shapes.ts`
 * (`cells.ts` grid from the line start, size = cell, `VORONOI_SEED`).
 */
import { cellCentersNear, HEX_CORNERS } from '~/utils/effects/cells';
import { VORONOI_SEED } from '~/utils/effects/pattern-shapes';
import type { PatternShape } from '~/utils/effects/types';
import type { ScreenPoint } from './glyph-geometry';

/** Most cells drawn (tiny cells stay cheap: the nearest ones only). */
export const MAX_GRID_CELLS = 400;
/** Most cells of reach around the origin (bounds the candidates before the cap). */
const MAX_REACH_CELLS = 12;

/** Whether a shape draws its grid as cells (hexagons or Voronoi sites). */
export function isCellShape(shape: PatternShape): shape is 'hex' | 'voronoi' {
  return shape === 'hex' || shape === 'voronoi';
}

/**
 * Cell centers (hex) or sites (voronoi) in px of the line frame within
 * `reachPx` of the origin, nearest first, at most `MAX_GRID_CELLS`. Empty
 * for every other shape.
 */
export function gridCellPoints(shape: PatternShape, cellPx: number, reachPx: number): ScreenPoint[] {
  if (!isCellShape(shape) || !(cellPx > 0)) return [];
  const reach = Math.min(MAX_REACH_CELLS, reachPx / cellPx + 1);
  const seed = shape === 'voronoi' ? VORONOI_SEED : 0;
  return cellCentersNear(shape, reach, seed, MAX_GRID_CELLS).map(c => ({ x: c.u * cellPx, y: c.v * cellPx }));
}

/** SVG polygon points of a hexagon of width `cellPx` around (0, 0) (pointy top). */
export function hexOutline(cellPx: number): string {
  const r = (v: number) => Math.round(v * 100) / 100;
  return HEX_CORNERS.map(c => `${r(c.u * cellPx)},${r(c.v * cellPx)}`).join(' ');
}

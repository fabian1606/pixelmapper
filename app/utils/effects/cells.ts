/**
 * Cell grids in the normalized world (pure, shared): which cell a point lies
 * in for squares, Voronoi and hexagons, laid out from an origin with a cell
 * size and a rotation. Used by the pattern `space` shapes `voronoi` / `hex`
 * (`pattern-shapes.ts`) and meant for every other "Unit = Cells" consumer
 * (e.g. textures): every head gets a cell id, a stable key and the cell's
 * center, so all heads of a cell can share one value.
 *
 * Layout (cell units = world distance / size, measured in the grid frame:
 * `u` along the rotation angle, `v` across it, both from the origin):
 * - squares: cell (i, j) = (⌊u⌋, ⌊v⌋), center (i + ½, j + ½).
 * - hex: pointy-top hexagons of width `size`; rows `v` apart by √3⁄2, odd
 *   rows shifted by ½. Axial `q = i − (j − (j & 1)) / 2`, `r = j`.
 * - voronoi: one site per square cell, jittered inside it by a hash of the
 *   cell (and `seed`), every point belongs to the nearest site of the 5×5
 *   neighbourhood. Same seed = same layout.
 */
import type { Vec2 } from './types';

/** Cell shapes of the module. */
export type CellShape = 'squares' | 'voronoi' | 'hex';

/** Placement of a grid in the normalized world. */
export interface CellGrid {
  /** Grid origin (a cell corner for squares, a cell center for hex). */
  origin: Vec2;
  /** Cell size (normalized world units, > 0): square side, hex width, site spacing. */
  size: number;
  /** Rotation in radians (screen, y down); 0 = cells aligned with +x. */
  angle?: number;
  /** Voronoi layout seed (absent = 0). */
  seed?: number;
}

/** The cell a point lies in. */
export interface Cell {
  /** Integer cell coordinates in the grid frame (hex: column, row). */
  i: number;
  j: number;
  /** Stable key of the cell (`"i:j"`), equal for every point in it. */
  key: string;
  /** Stable 32-bit id of the cell (hash of i and j), e.g. for seeds. */
  id: number;
  /** Cell center in the normalized world. */
  center: Vec2;
}

/** √3 / 2: hex row spacing in cell widths. */
const HEX_ROW = Math.sqrt(3) / 2;
/** Jitter of a Voronoi site inside its square (0.15 … 0.85). */
const JITTER_MIN = 0.15;
const JITTER_SPAN = 0.7;

/** 32-bit hash of two integers and a seed (murmur3 finalizer). */
export function cellHash(i: number, j: number, seed = 0): number {
  let h = (seed ^ Math.imul(i | 0, 0x9e3779b1) ^ Math.imul(j | 0, 0x85ebca77)) >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d);
  h ^= h >>> 15;
  h = Math.imul(h, 0x846ca68b);
  h ^= h >>> 16;
  return h >>> 0;
}

/** Hash → [0, 1). */
function unit(i: number, j: number, seed: number): number {
  return cellHash(i, j, seed) / 0x100000000;
}

/** World point → grid frame in cell units. */
export function toGrid(grid: CellGrid, p: Vec2): { u: number; v: number } {
  const a = grid.angle ?? 0;
  const c = Math.cos(a);
  const s = Math.sin(a);
  const dx = p.x - grid.origin.x;
  const dy = p.y - grid.origin.y;
  const size = Math.max(1e-9, grid.size);
  return { u: (dx * c + dy * s) / size, v: (-dx * s + dy * c) / size };
}

/** Grid frame (cell units) → world point. */
export function fromGrid(grid: CellGrid, u: number, v: number): Vec2 {
  const a = grid.angle ?? 0;
  const c = Math.cos(a);
  const s = Math.sin(a);
  const x = u * grid.size;
  const y = v * grid.size;
  return { x: grid.origin.x + x * c - y * s, y: grid.origin.y + x * s + y * c };
}

/** Center (cell units) of hex cell (column i, row j). */
export function hexCenter(i: number, j: number): { u: number; v: number } {
  const odd = ((j % 2) + 2) % 2;
  return { u: i + odd * 0.5, v: j * HEX_ROW };
}

/** Site (cell units) of Voronoi cell (i, j). */
export function voronoiSite(i: number, j: number, seed = 0): { u: number; v: number } {
  return { u: i + JITTER_MIN + JITTER_SPAN * unit(i, j, seed), v: j + JITTER_MIN + JITTER_SPAN * unit(j + 40, i + 9, seed) };
}

/** Cell (column, row) and center (cell units) of `g` for a shape. */
function locate(shape: CellShape, g: { u: number; v: number }, seed: number): { i: number; j: number; u: number; v: number } {
  if (shape === 'squares') {
    const i = Math.floor(g.u);
    const j = Math.floor(g.v);
    return { i, j, u: i + 0.5, v: j + 0.5 };
  }
  let best = { i: 0, j: 0, u: 0, v: 0 };
  let bestD = Infinity;
  if (shape === 'hex') {
    const j0 = Math.round(g.v / HEX_ROW);
    for (let dj = -1; dj <= 1; dj++) {
      const j = j0 + dj;
      const odd = ((j % 2) + 2) % 2;
      const i0 = Math.round(g.u - odd * 0.5);
      for (let di = -1; di <= 1; di++) {
        const c = hexCenter(i0 + di, j);
        const d = (g.u - c.u) ** 2 + (g.v - c.v) ** 2;
        if (d < bestD) { bestD = d; best = { i: i0 + di, j, ...c }; }
      }
    }
    return best;
  }
  const gi = Math.floor(g.u);
  const gj = Math.floor(g.v);
  // 5×5: with sites jittered to 0.15–0.85 the nearest site can lie two cells away.
  for (let di = -2; di <= 2; di++) {
    for (let dj = -2; dj <= 2; dj++) {
      const site = voronoiSite(gi + di, gj + dj, seed);
      const d = (g.u - site.u) ** 2 + (g.v - site.v) ** 2;
      if (d < bestD) { bestD = d; best = { i: gi + di, j: gj + dj, ...site }; }
    }
  }
  return best;
}

/** The cell of `p` in a grid of `shape`. */
export function cellAt(shape: CellShape, grid: CellGrid, p: Vec2): Cell {
  const hit = locate(shape, toGrid(grid, p), grid.seed ?? 0);
  return { i: hit.i, j: hit.j, key: `${hit.i}:${hit.j}`, id: cellHash(hit.i, hit.j), center: fromGrid(grid, hit.u, hit.v) };
}

/**
 * Hex axial coordinates of a cell (q, r): neighbours differ by (±1, 0),
 * (0, ±1) or (±1, ∓1), so `(q − r) mod 3` colours the hexagons in three.
 */
export function hexAxial(cell: Pick<Cell, 'i' | 'j'>): { q: number; r: number } {
  const odd = ((cell.j % 2) + 2) % 2;
  return { q: cell.i - (cell.j - odd) / 2, r: cell.j };
}

/**
 * Cell centers (or Voronoi sites) in cell units around the origin within
 * `reach` cells, for drawing a faint grid (at most `max` of them, nearest first).
 */
export function cellCentersNear(shape: CellShape, reach: number, seed = 0, max = 400): { u: number; v: number }[] {
  const n = Math.max(1, Math.ceil(reach));
  const out: { u: number; v: number }[] = [];
  for (let j = -n; j <= n; j++) {
    for (let i = -n; i <= n; i++) {
      out.push(shape === 'hex' ? hexCenter(i, j) : shape === 'voronoi' ? voronoiSite(i, j, seed) : { u: i + 0.5, v: j + 0.5 });
    }
  }
  return out.sort((a, b) => a.u * a.u + a.v * a.v - (b.u * b.u + b.v * b.v)).slice(0, max);
}

/** Corner offsets (cell units) of a pointy-top hexagon of width 1 around its center. */
export const HEX_CORNERS: readonly { u: number; v: number }[] = Array.from({ length: 6 }, (_, k) => {
  const a = ((30 + 60 * k) * Math.PI) / 180;
  const r = 1 / Math.sqrt(3);
  return { u: r * Math.cos(a), v: r * Math.sin(a) };
});

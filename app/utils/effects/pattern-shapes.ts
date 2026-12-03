/**
 * Space unit of a pattern (approved UX SH-A, plan §4.7), pure: every head
 * gets the number of the shape cell it lies in. The line gives the origin
 * (its start), the direction (its angle) and, with `cell`, the cell size;
 * cells are counted from the origin and compacted to 0..n−1 before folding.
 */
import type { PatternShape, Vec2 } from './types';

/** Shape of a pattern without one. */
export const DEFAULT_SHAPE: PatternShape = 'checker';
/** Sectors of the `sectors` shape without a count. */
export const SECTOR_COUNT = 8;
/** Range of the sector count ("Sectors" fader). */
export const MIN_SECTORS = 2;
export const MAX_SECTORS = 32;

/** Sector count of a pattern (whole number in MIN_SECTORS … MAX_SECTORS, default SECTOR_COUNT). */
export function sectorCount(sectors: number | undefined): number {
  if (typeof sectors !== 'number' || !Number.isFinite(sectors)) return SECTOR_COUNT;
  return Math.min(MAX_SECTORS, Math.max(MIN_SECTORS, Math.round(sectors)));
}
/** Smallest cell (normalized world units). */
export const MIN_CELL = 0.002;

/** Shape options in panel order. */
export const PATTERN_SHAPES: readonly PatternShape[] = ['stripes', 'checker', 'rings', 'diamonds', 'sectors'];

/** Unit direction of a line (+x when degenerate) and its length. */
export function lineAxis(from: Vec2, to: Vec2): { ux: number; uy: number; length: number } {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.hypot(dx, dy);
  return length < 1e-9 ? { ux: 1, uy: 0, length: 0 } : { ux: dx / length, uy: dy / length, length };
}

/** Cell size of a line: `cell`, else a quarter of the line (at least `MIN_CELL`). */
export function cellSize(cell: number | undefined, from: Vec2, to: Vec2): number {
  if (typeof cell === 'number' && Number.isFinite(cell) && cell > 0) return Math.max(MIN_CELL, cell);
  return Math.max(MIN_CELL, lineAxis(from, to).length / 4);
}

/** Point of the cell-size handle: `cell` along the line from its start. */
export function cellHandlePoint(from: Vec2, to: Vec2, cell: number): Vec2 {
  const { ux, uy } = lineAxis(from, to);
  return { x: from.x + ux * cell, y: from.y + uy * cell };
}

/** Cell size from a dragged handle: the projection on the line (≥ `MIN_CELL`). */
export function cellFromHandle(from: Vec2, to: Vec2, p: Vec2): number {
  const { ux, uy } = lineAxis(from, to);
  return Math.max(MIN_CELL, (p.x - from.x) * ux + (p.y - from.y) * uy);
}

/**
 * Raw cell index of `p` (any integer; equal = same cell). `s` runs along
 * the line, `q` across it, both in cells; `sectors` = sector count.
 */
export function shapeCell(shape: PatternShape, p: Vec2, from: Vec2, to: Vec2, cell: number, sectors = SECTOR_COUNT): number {
  const { ux, uy } = lineAxis(from, to);
  const px = p.x - from.x;
  const py = p.y - from.y;
  const s = (px * ux + py * uy) / cell;
  const q = (-px * uy + py * ux) / cell;
  switch (shape) {
    case 'stripes': return Math.floor(s);
    case 'rings': return Math.floor(Math.hypot(s, q));
    case 'diamonds': return Math.floor(Math.abs(s) + Math.abs(q));
    case 'sectors': {
      let a = Math.atan2(q, s);
      if (a < 0) a += 2 * Math.PI;
      const n = sectorCount(sectors);
      return Math.min(n - 1, Math.floor(a / (2 * Math.PI / n)));
    }
    default: return Math.floor(s) + Math.floor(q);
  }
}

/** Compact ranks (0..n−1) of raw cell indices by key. */
export function cellRanks(cells: ReadonlyMap<string, number>): { ranks: Record<string, number>; rankCount: number } {
  const distinct = [...new Set(cells.values())].sort((a, b) => a - b);
  const index = new Map(distinct.map((v, i) => [v, i]));
  const ranks: Record<string, number> = {};
  for (const [k, v] of cells) ranks[k] = index.get(v)!;
  return { ranks, rankCount: distinct.length };
}

/**
 * Canvas handles of the selected texture (texture package 2026-12), pure:
 *
 * - Arrow (noise with patches, wave with the `direction` offset): a line
 *   with an arrow head; the round tail handle moves the whole arrow, the
 *   head sets direction and length (≥ `MIN_ARROW_LENGTH`).
 * - Cells grid (unit `cells`): the faint grid of the pattern space grid
 *   (`spaceGridView`), a round move handle on the grid origin and a square
 *   handle at origin + direction × size that sets cell size and rotation.
 *
 * Every patch is computed from the drag-start value (never cumulatively from
 * previews), so a drag previews live and commits as one undo step.
 */
import { MIN_ARROW_LENGTH, MIN_CELL_SIZE } from '~/utils/effects/texture-features';
import type { PatternShape, Texture, TextureArrow, TextureCells, TextureCellShape, Vec2 } from '~/utils/effects/types';
import { ARROW_HALF_WIDTH_PX, ARROW_HEAD_PX, type ScreenPoint } from './glyph-geometry';
import { spaceGridView, type SpaceGridView } from './pattern-canvas';

// ── Types ────────────────────────────────────────────────────────────────────

/** Which texture handle is dragged. */
export type TextureGizmoRole = 'arrowMove' | 'arrowTip' | 'cellsMove' | 'cellsSize';

/** A running texture handle drag: pointer and value at drag start. */
export interface TextureGizmoDrag {
  type: 'texture-gizmo';
  /** Texture id. */
  id: string;
  role: TextureGizmoRole;
  /** Pointer at drag start (normalized world). */
  grab: Vec2;
  /** Arrow at drag start (arrow roles). */
  startArrow?: TextureArrow;
  /** Cell grid at drag start (cells roles). */
  startCells?: TextureCells;
}

/** The texture arrow in viewport px. */
export interface TextureArrowView {
  /** Tail (round move handle). */
  start: ScreenPoint;
  /** Where the line ends (base of the head). */
  lineEnd: ScreenPoint;
  tip: ScreenPoint;
  /** SVG polygon points of the head (also the tip handle). */
  head: string;
  /** Tooltip of the handles. */
  title: string;
}

// ── Constants ────────────────────────────────────────────────────────────────

/** Tooltip of the noise arrow. */
export const NOISE_ARROW_TITLE = 'Drift direction · length = patch size';
/** Tooltip of the wave arrow. */
export const WAVE_ARROW_TITLE = 'Line direction · length = wavelength';
/** Tooltip of the cells move handle. */
export const CELLS_MOVE_TITLE = 'Move cells';
/** Tooltip of the cells size handle. */
export const CELLS_SIZE_TITLE = 'Cell size · rotation';

/** Undo labels by role. */
const LABELS: Record<TextureGizmoRole, string> = {
  arrowMove: 'Move Arrow',
  arrowTip: 'Change Arrow',
  cellsMove: 'Move Cells',
  cellsSize: 'Change Cells',
};

/** Pattern grid shape that draws a texture cell shape. */
const GRID_SHAPES: Record<TextureCellShape, PatternShape> = { squares: 'checker', hex: 'hex', voronoi: 'voronoi' };

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Rounds to 0.01 px so SVG strings stay short and stable. */
function n(v: number): number {
  return Math.round(v * 100) / 100;
}

/** Undo label of a texture handle drag. */
export function textureGizmoLabel(role: TextureGizmoRole): string {
  return LABELS[role];
}

/** Tooltip of a texture's arrow (noise = drift, wave = lines). */
export function arrowTitle(t: Pick<Texture, 'kind'>): string {
  return t.kind === 'noise' ? NOISE_ARROW_TITLE : WAVE_ARROW_TITLE;
}

// ── Arrow ────────────────────────────────────────────────────────────────────

/** Arrow in viewport px: line, head polygon, tooltip. */
export function textureArrowView(arrow: TextureArrow, project: (p: Vec2) => ScreenPoint, title: string): TextureArrowView {
  const start = project(arrow.from);
  const tip = project(arrow.to);
  const dx = tip.x - start.x;
  const dy = tip.y - start.y;
  const len = Math.hypot(dx, dy);
  // Unit direction (+x for a degenerate arrow) and the head base.
  const ux = len > 1e-6 ? dx / len : 1;
  const uy = len > 1e-6 ? dy / len : 0;
  const headLen = Math.min(ARROW_HEAD_PX, len);
  const base = { x: tip.x - ux * headLen, y: tip.y - uy * headLen };
  const left = { x: base.x - uy * ARROW_HALF_WIDTH_PX, y: base.y + ux * ARROW_HALF_WIDTH_PX };
  const right = { x: base.x + uy * ARROW_HALF_WIDTH_PX, y: base.y - ux * ARROW_HALF_WIDTH_PX };
  return {
    start,
    lineEnd: base,
    tip,
    head: `${n(tip.x)},${n(tip.y)} ${n(left.x)},${n(left.y)} ${n(right.x)},${n(right.y)}`,
    title,
  };
}

/**
 * Arrow drag from the drag-start arrow `start`: `move` shifts it by the
 * pointer offset `p − grab`; `tip` puts the head at `p` (direction +
 * length), at least `MIN_ARROW_LENGTH` from the tail (a too short arrow
 * keeps the pointer's direction, or the start direction on the tail).
 */
export function arrowDragPatch(start: TextureArrow, role: 'move' | 'tip', grab: Vec2, p: Vec2): { arrow: TextureArrow } {
  if (role === 'move') {
    const dx = p.x - grab.x;
    const dy = p.y - grab.y;
    return { arrow: { from: { x: start.from.x + dx, y: start.from.y + dy }, to: { x: start.to.x + dx, y: start.to.y + dy } } };
  }
  const from = { ...start.from };
  const dx = p.x - from.x;
  const dy = p.y - from.y;
  const len = Math.hypot(dx, dy);
  if (len >= MIN_ARROW_LENGTH) return { arrow: { from, to: { x: p.x, y: p.y } } };
  // Too short: keep the direction (pointer's, else the start arrow's), clamp the length.
  let ux = dx / len;
  let uy = dy / len;
  if (!(len > 1e-9)) {
    const sx = start.to.x - start.from.x;
    const sy = start.to.y - start.from.y;
    const sl = Math.hypot(sx, sy);
    ux = sl > 1e-9 ? sx / sl : 1;
    uy = sl > 1e-9 ? sy / sl : 0;
  }
  return { arrow: { from, to: { x: from.x + ux * MIN_ARROW_LENGTH, y: from.y + uy * MIN_ARROW_LENGTH } } };
}

// ── Cells grid ───────────────────────────────────────────────────────────────

/** Point of the square size handle: origin + direction × size. */
export function cellsHandlePoint(cells: TextureCells): Vec2 {
  const a = cells.angle ?? 0;
  return { x: cells.origin.x + Math.cos(a) * cells.size, y: cells.origin.y + Math.sin(a) * cells.size };
}

/**
 * Faint grid of a texture's cells, drawn like the pattern space grid: a
 * synthetic line from the origin along the angle, one cell long. The move
 * handle sits on the origin, the square handle at origin + direction × size.
 */
export function cellsGridView(
  cells: TextureCells,
  project: (p: Vec2) => ScreenPoint,
  pxPerUnit: number,
  viewport: { width: number; height: number },
): SpaceGridView {
  const to = cellsHandlePoint(cells);
  const shape = GRID_SHAPES[cells.shape] ?? 'checker';
  const view = spaceGridView({ from: cells.origin, to, cell: cells.size, shape }, project, pxPerUnit, viewport);
  return { ...view, move: project(cells.origin), handle: project(to) };
}

/** Move drag: the drag-start grid shifted by the pointer offset `p − grab` (size, angle, shape stay). */
export function cellsMovePatch(start: TextureCells, grab: Vec2, p: Vec2): { cells: TextureCells } {
  return { cells: { ...start, origin: { x: start.origin.x + p.x - grab.x, y: start.origin.y + p.y - grab.y } } };
}

/**
 * Size handle drag: size = distance origin → pointer (≥ `MIN_CELL_SIZE`),
 * angle = direction origin → pointer (the start angle on the origin itself).
 */
export function cellsSizePatch(start: TextureCells, p: Vec2): { cells: TextureCells } {
  const dx = p.x - start.origin.x;
  const dy = p.y - start.origin.y;
  const len = Math.hypot(dx, dy);
  const angle = len > 1e-9 ? Math.atan2(dy, dx) : (start.angle ?? 0);
  return { cells: { ...start, size: Math.max(MIN_CELL_SIZE, len), angle } };
}

// ── Drag ─────────────────────────────────────────────────────────────────────

/** Texture patch of a running handle drag at pointer `p` (empty without a start value). */
export function textureGizmoPatch(d: TextureGizmoDrag, p: Vec2): Partial<Texture> {
  switch (d.role) {
    case 'arrowMove': return d.startArrow ? arrowDragPatch(d.startArrow, 'move', d.grab, p) : {};
    case 'arrowTip': return d.startArrow ? arrowDragPatch(d.startArrow, 'tip', d.grab, p) : {};
    case 'cellsMove': return d.startCells ? cellsMovePatch(d.startCells, d.grab, p) : {};
    case 'cellsSize': return d.startCells ? cellsSizePatch(d.startCells, p) : {};
  }
}

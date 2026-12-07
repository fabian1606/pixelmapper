/**
 * Pattern units on the canvas (approved UX U-A, S-A, SH-A, plan §4.7),
 * pure part: number positions for fixtures and heads, the space grid and
 * its cell handle in viewport px, Reassign hits on heads and the cell drag.
 * Rendered by `PatternCanvasExtras.vue` and the badges of the overlay.
 */
import { setPatternLine } from '~/utils/effects/pattern';
import { headsOf, patternHeadKey } from '~/utils/effects/pattern-units';
import type { PatternFixture } from '~/utils/effects/pattern-units';
import { cellFromHandle, cellHandlePoint, sectorCount } from '~/utils/effects/pattern-shapes';
import type { MotionSegment, PatternShape, PatternUnit, Vec2 } from '~/utils/effects/types';
import type { ScreenPoint } from './glyph-geometry';
import { gridCellPoints, hexOutline, isCellShape } from './space-grid-cells';
import { distanceToSegment, FIXTURE_HIT_PX, numberBadges } from './pattern-overlay';
import type { NumberBadge, ScreenFixture } from './pattern-overlay';

/** From this many numbered heads on, digits show only near the line. */
export const MANY_HEADS = 160;
/** Above this many numbered heads, no digits at all (the running pattern shows the order). */
export const MAX_HEAD_DIGITS = 600;
/** Upper bound of grid lines per direction (very small cells). */
export const MAX_GRID_LINES = 240;
/** "Near the line" distance for head digits (px). */
const NEAR_LINE_HEADS_PX = 40;

/** Reassign hints by unit (approved UX R1, extended for heads and groups). */
export const PATTERN_REASSIGN_HINTS: Record<Exclude<PatternUnit, 'space'>, string> = {
  group: 'Click a fixture of each group in order · Shift-click = same step · or draw a line',
  fixture: 'Click fixtures in order · Shift-click = same step · or draw a line',
  head: 'Click heads in order · Shift-click = same step · or draw a line',
};

/** Hints after a line switched the repeat (approved UX S-A). */
export const REPEAT_HINTS = { container: 'Repeats in each fixture', rig: 'Orders across the rig' } as const;

/** One head in viewport px with its key. */
export interface ScreenHead extends ScreenPoint {
  key: string;
}

/** Heads of the fixtures in viewport px. */
export function screenHeads(fixtures: readonly PatternFixture[], project: (p: Vec2) => ScreenPoint): ScreenHead[] {
  return fixtures.flatMap(f => headsOf(f).map((h, i) => ({ key: patternHeadKey(f.id, i), ...project(h) })));
}

/** A number on the canvas: a badge (fixtures, groups) or a digit on a head. */
export interface PatternBadge extends NumberBadge {
  /** Digit centered on a head (no badge circle). */
  head: boolean;
}

/**
 * Numbers of the selected pattern: fixture keys as badges (`numberBadges`),
 * head keys as digits on their heads — only near the line from `MANY_HEADS`
 * on, none above `MAX_HEAD_DIGITS`.
 */
export function patternBadges(
  numbers: Readonly<Record<string, number>>,
  fixtures: readonly ScreenFixture[],
  heads: readonly ScreenHead[],
  line: { start: ScreenPoint; end: ScreenPoint } | null,
): PatternBadge[] {
  const out: PatternBadge[] = numberBadges(numbers, fixtures, line).map(b => ({ ...b, head: false }));
  const numbered = heads.filter(h => numbers[h.key] !== undefined);
  if (numbered.length === 0 || numbered.length > MAX_HEAD_DIGITS) return out;
  const nearOnly = !!line && numbered.length >= MANY_HEADS;
  for (const h of numbered) {
    if (nearOnly && distanceToSegment(h, line!.start, line!.end) > NEAR_LINE_HEADS_PX) continue;
    out.push({ id: h.key, x: h.x, y: h.y, n: numbers[h.key]!, head: true });
  }
  return out;
}

/** Nearest head within `maxPx` of `p` (Reassign click on the head unit). */
export function nearestHead(heads: readonly ScreenHead[], p: ScreenPoint, maxPx = FIXTURE_HIT_PX): ScreenHead | null {
  let best: ScreenHead | null = null;
  let bestD = maxPx;
  for (const h of heads) {
    const d = Math.hypot(h.x - p.x, h.y - p.y);
    if (d <= bestD) { best = h; bestD = d; }
  }
  return best;
}

// ── Space grid ───────────────────────────────────────────────────────────────

/** The space grid in viewport px: lines in the frame of the drawn line. */
export interface SpaceGridView {
  shape: PatternShape;
  /** Line start (grid origin) and angle (deg) in px. */
  x: number;
  y: number;
  angle: number;
  /** Cell size in px. */
  cell: number;
  /** Grid offsets (multiples of `cell`) to draw in each direction. */
  steps: number[];
  /** Ray length (px) of sectors and line length of stripes / checker. */
  reach: number;
  /** Cell-size handle (absent for sectors). */
  handle: ScreenPoint | null;
  /** Move handle (middle of the line): shifts line and grid together. */
  move: ScreenPoint;
  /** Ray angles (deg, in the line frame) of the sectors shape; empty otherwise. */
  sectorAngles: number[];
  /** Hex cell centers / Voronoi sites in px of the line frame (capped); empty otherwise. */
  cells: ScreenPoint[];
  /** Hexagon outline around (0, 0) in px (SVG points) for `hex`; empty otherwise. */
  hex: string;
}

/**
 * Grid view of a space pattern. `reach` covers the whole viewport from the
 * origin; the number of lines is capped (`MAX_GRID_LINES`).
 */
export function spaceGridView(
  space: { from: Vec2; to: Vec2; cell: number; shape: PatternShape; sectors?: number },
  project: (p: Vec2) => ScreenPoint,
  pxPerUnit: number,
  viewport: { width: number; height: number },
): SpaceGridView {
  const a = project(space.from);
  const b = project(space.to);
  const angle = Math.atan2(b.y - a.y, b.x - a.x) * (180 / Math.PI);
  const cell = Math.max(1, space.cell * pxPerUnit);
  const corners = [[0, 0], [viewport.width, 0], [0, viewport.height], [viewport.width, viewport.height]];
  const reach = Math.max(...corners.map(([x, y]) => Math.hypot(x! - a.x, y! - a.y)));
  const n = Math.min(MAX_GRID_LINES, Math.ceil(reach / cell));
  // Sectors draw rays, hex / voronoi draw cells: no line offsets.
  const steps = space.shape === 'sectors' || isCellShape(space.shape) ? [] : Array.from({ length: n * 2 + 1 }, (_, i) => i - n);
  const handle = space.shape === 'sectors' ? null : project(cellHandlePoint(space.from, space.to, space.cell));
  const move = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  const sectors = sectorCount(space.sectors);
  const sectorAngles = space.shape === 'sectors' ? Array.from({ length: sectors }, (_, k) => (k * 360) / sectors) : [];
  const cells = gridCellPoints(space.shape, cell, reach);
  const hex = space.shape === 'hex' ? hexOutline(cell) : '';
  return { shape: space.shape, x: a.x, y: a.y, angle, cell, steps, reach, handle, move, sectorAngles, cells, hex };
}

/** Cell size from the dragged handle at `p` (normalized world). */
export function cellDrag(space: { from: Vec2; to: Vec2 }, p: Vec2): number {
  return cellFromHandle(space.from, space.to, p);
}

/**
 * Move-handle drag: the line drawn at drag start, shifted by the pointer
 * offset `p − grab` (direction, length, cell and shape stay).
 */
export function moveLinePatch(seg: MotionSegment, line: { from: Vec2; to: Vec2 }, grab: Vec2, p: Vec2): Partial<MotionSegment> {
  const dx = p.x - grab.x;
  const dy = p.y - grab.y;
  const from = { x: line.from.x + dx, y: line.from.y + dy };
  const to = { x: line.to.x + dx, y: line.to.y + dy };
  return { pattern: setPatternLine(seg, from, to).pattern, origin: from, target: to };
}

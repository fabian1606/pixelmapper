/**
 * Texture units resolved on the host (texture package 2026-12), pure.
 *
 * A texture's `unit` decides which heads share one value. Like pattern
 * ranks, units are resolved here and sent to the engine as a table
 * (packet 0x17 v8, `effects-texture-wire.ts`): every unit has a stable
 * 32-bit id (its random seed), a representative position (noise sample
 * point, wave direction offset) and an alternate phase 0–1 (wave
 * `alternate` offset); entries map a whole fixture (head null) or one head
 * to a unit. Heads without an entry keep their own value (`pixel`).
 *
 * - pixel: no table, except for the wave `alternate` offset (one unit per
 *   head, phase by (fixture index + head index) parity, a checker on matrices).
 * - fixture: one unit per fixture at its position, phase by index parity.
 * - group: one unit per sidebar group (primary group, `byGroup` — the same
 *   rule as the pattern `group` unit: linked members are ignored, a fixture
 *   in no group is a unit of its own) at the mean of its fixture positions,
 *   phase by group index parity.
 * - all: one unit for the whole effect at the center of its heads.
 * - cells: one unit per cell of `Texture.cells` (`cells.ts`) that holds a
 *   head, at the cell center; phase by checker parity (squares), three
 *   phases (hex, `(q − r) mod 3`) or a hash of the cell (voronoi).
 *
 * Positions are in the view face of the fixtures passed in (the texture's
 * face, see `patternFixtures`).
 */
import { cellAt, cellHash, hexAxial } from './cells';
import type { CellGrid } from './cells';
import { byGroup, headsOf } from './pattern-units';
import type { PatternFixture, PatternGroup } from './pattern-units';
import { VORONOI_SEED } from './pattern-shapes';
import { cellShapeOf, unitOf, waveOffsetOf } from './texture-features';
import type { Effect, Texture, TextureCellShape } from './types';

// ── Types ────────────────────────────────────────────────────────────────────

/** One unit: seed id, representative position, alternate phase. */
export interface TextureUnitItem {
  /** Stable 32-bit id (seed of the unit's random values). */
  id: number;
  x: number;
  y: number;
  /** Phase offset 0–1 of the wave `alternate` offset. */
  phase: number;
}

/** A whole fixture (`head` null) or one head mapped to a unit index. */
export interface TextureUnitEntry {
  fixtureId: string | number;
  head: number | null;
  unit: number;
}

/** Resolved units of one texture. */
export interface TextureUnitTable {
  units: TextureUnitItem[];
  entries: TextureUnitEntry[];
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/** FNV-1a of a string (stable unit ids of fixtures and groups). */
function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193);
  return h >>> 0;
}

/** Positive modulo. */
function mod(a: number, n: number): number {
  return ((a % n) + n) % n;
}

/** Salt of a cell shape (different shapes give different seeds). */
const SHAPE_SALT: Record<TextureCellShape, number> = { squares: 0x51, voronoi: 0x52, hex: 0x53 };

/** The cell grid of a texture in `cells.ts` form (voronoi with the pattern seed, as drawn). */
export function textureCellGrid(t: Pick<Texture, 'cells'>): CellGrid | null {
  const c = t.cells;
  if (!c || !(c.size > 0) || !Number.isFinite(c.origin.x) || !Number.isFinite(c.origin.y)) return null;
  return { origin: c.origin, size: c.size, angle: c.angle ?? 0, seed: cellShapeOf(t) === 'voronoi' ? VORONOI_SEED : 0 };
}

/** Alternate phase of a cell: checker (squares), three phases (hex), hash (voronoi). */
export function cellPhase(shape: TextureCellShape, cell: { i: number; j: number; id: number }): number {
  if (shape === 'squares') return mod(cell.i + cell.j, 2) / 2;
  if (shape === 'hex') {
    const { q, r } = hexAxial(cell);
    return mod(q - r, 3) / 3;
  }
  return Math.floor((cell.id / 0x100000000) * 2) / 2;
}

/** Mean of points (0.5, 0.5 for none). */
function mean(points: readonly { x: number; y: number }[]): { x: number; y: number } {
  if (points.length === 0) return { x: 0.5, y: 0.5 };
  return { x: points.reduce((s, p) => s + p.x, 0) / points.length, y: points.reduce((s, p) => s + p.y, 0) / points.length };
}

// ── Resolution ───────────────────────────────────────────────────────────────

/** One unit per head; phase by (fixture index + head index) parity. */
function pixelUnits(targeted: readonly PatternFixture[]): TextureUnitTable {
  const units: TextureUnitItem[] = [];
  const entries: TextureUnitEntry[] = [];
  targeted.forEach((f, fi) => headsOf(f).forEach((h, hi) => {
    entries.push({ fixtureId: f.id, head: hi, unit: units.length });
    units.push({ id: cellHash(fi, hi, fnv1a(String(f.id))), x: h.x, y: h.y, phase: mod(fi + hi, 2) / 2 });
  }));
  return { units, entries };
}

/** One unit per fixture. */
function fixtureUnits(targeted: readonly PatternFixture[]): TextureUnitTable {
  return {
    units: targeted.map((f, i) => ({ id: fnv1a(`f:${f.id}`), x: f.fixturePosition.x, y: f.fixturePosition.y, phase: mod(i, 2) / 2 })),
    entries: targeted.map((f, i) => ({ fixtureId: f.id, head: null, unit: i })),
  };
}

/** One unit per sidebar group (fixtures in no group: one each). */
function groupUnits(targeted: readonly PatternFixture[], groups: readonly PatternGroup[]): TextureUnitTable {
  const units: TextureUnitItem[] = [];
  const entries: TextureUnitEntry[] = [];
  byGroup(targeted, groups).forEach((members, gi) => {
    const c = mean(members.map(f => f.fixturePosition));
    for (const f of members) entries.push({ fixtureId: f.id, head: null, unit: gi });
    units.push({ id: fnv1a(`g:${members[0]!.id}`), x: c.x, y: c.y, phase: mod(gi, 2) / 2 });
  });
  return { units, entries };
}

/** One unit for every head at the center of their bounding box. */
function allUnits(targeted: readonly PatternFixture[]): TextureUnitTable {
  const heads = targeted.flatMap(f => [...headsOf(f)]);
  let cx = 0.5, cy = 0.5;
  if (heads.length) {
    const xs = heads.map(h => h.x), ys = heads.map(h => h.y);
    cx = (Math.min(...xs) + Math.max(...xs)) / 2;
    cy = (Math.min(...ys) + Math.max(...ys)) / 2;
  }
  return { units: [{ id: fnv1a('all'), x: cx, y: cy, phase: 0 }], entries: targeted.map(f => ({ fixtureId: f.id, head: null, unit: 0 })) };
}

/** One unit per occupied cell of the texture's grid (null without a grid). */
function cellUnits(t: Pick<Texture, 'cells'>, targeted: readonly PatternFixture[]): TextureUnitTable | null {
  const grid = textureCellGrid(t);
  if (!grid) return null;
  const shape = cellShapeOf(t);
  const units: TextureUnitItem[] = [];
  const entries: TextureUnitEntry[] = [];
  const byKey = new Map<string, number>();
  for (const f of targeted) {
    headsOf(f).forEach((h, hi) => {
      const cell = cellAt(shape, grid, h);
      let index = byKey.get(cell.key);
      if (index === undefined) {
        index = units.length;
        byKey.set(cell.key, index);
        units.push({ id: cellHash(cell.i, cell.j, SHAPE_SALT[shape]), x: cell.center.x, y: cell.center.y, phase: cellPhase(shape, cell) });
      }
      entries.push({ fixtureId: f.id, head: hi, unit: index });
    });
  }
  return { units, entries };
}

/** True when a texture sends a unit table (every unit but `pixel`, and the wave's alternate offset). */
export function needsUnitTable(t: Texture): boolean {
  return unitOf(t) !== 'pixel' || (t.kind === 'strobe' && waveOffsetOf(t) === 'alternate');
}

/**
 * Units of a texture over the effect's fixtures (`fixtures` = every layout
 * fixture in the texture's face; the effect's ones are picked in that
 * order). Null = no table: every head keeps its own value (unit `pixel`,
 * or `cells` without a grid).
 */
export function textureUnitTable(
  effect: Pick<Effect, 'fixtureIds'>,
  texture: Texture,
  fixtures: readonly PatternFixture[],
  groups: readonly PatternGroup[] = [],
): TextureUnitTable | null {
  const ids = new Set(effect.fixtureIds.map(String));
  const targeted = fixtures.filter(f => ids.has(String(f.id)));
  switch (unitOf(texture)) {
    case 'fixture': return fixtureUnits(targeted);
    case 'group': return groupUnits(targeted, groups);
    case 'all': return allUnits(targeted);
    case 'cells': return cellUnits(texture, targeted);
    default:
      // Only the wave's alternate offset needs per-head phases.
      return texture.kind === 'strobe' && waveOffsetOf(texture) === 'alternate' ? pixelUnits(targeted) : null;
  }
}

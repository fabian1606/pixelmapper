/**
 * Pattern motion order (effect-editor plan §4.6 "Pattern", §4.7 units).
 *
 * The order of a `pattern` segment is resolved here, never in the engine:
 * the unit (group, fixture, head, space cell) decides what shares a
 * number, the repeat whether the order restarts in each container
 * (`pattern-units.ts`), the order source ranks the units of a partition
 * (drawn line with symmetry detection, patch order; explicit Reassign
 * ranks first), the space unit numbers shape cells instead
 * (`pattern-shapes.ts`). Ranks are then folded (every n-th, pairs, halves);
 * the `random` fold instead deals the units into seeded random steps of
 * `lit` units each.
 * `buildEffectsBin` sends them per fixture or per head in packet 0x17; the
 * canvas shows `patternNumbers` (1-based).
 */
import type { SceneNode } from '~/utils/engine/core/group';
import { FixtureGroup } from '~/utils/engine/core/group';
import { DEFAULT_SNAP, lineStartsInside, resolveRanks } from '~/utils/engine/distribution/order';
import type { OrderPoint, RankSpacing, ResolvedRanks } from '~/utils/engine/distribution/order';
import { permutation } from '~/utils/engine/distribution/sample';
import { analyzeSelection } from '~/utils/engine/distribution/selection-shape';
import { cellRanks, cellSize, DEFAULT_SHAPE, sectorCount, shapeCell } from './pattern-shapes';
import {
  fixtureHoldingLine, fromFrame, headsOf, headTemplates, parseHeadKey, patternHeadKey, patternPartitions,
  referencePartition, toFrame,
} from './pattern-units';
import type { PatternFixture, PatternGroup, PatternPartition, PatternUnitItem, RankTarget } from './pattern-units';
import type {
  Effect, MotionPattern, MotionSegment, PatternFold, PatternOrder, PatternRepeat, PatternShape, PatternUnit, Vec2,
} from './types';

export type { PatternFixture, PatternGroup, PatternHead, RankTarget } from './pattern-units';
export { patternHeadKey, parseHeadKey } from './pattern-units';

/** Default pattern of a new segment: whole fixtures, drawn order, every 2nd. */
export const DEFAULT_PATTERN: Readonly<MotionPattern> = { unit: 'fixture', order: 'drawn', fold: 2 };

const ORDERS: readonly PatternOrder[] = ['drawn', 'patch'];
const FOLDS: readonly PatternFold[] = [1, 2, 3, 4, 'pairs', 'halves', 'random'];
const UNITS: readonly PatternUnit[] = ['group', 'fixture', 'head', 'space'];

/** The segment's pattern with defaults for missing or unknown fields. */
export function patternOf(seg: MotionSegment): MotionPattern {
  const p = { ...DEFAULT_PATTERN, ...seg.pattern };
  if (!UNITS.includes(p.unit)) p.unit = DEFAULT_PATTERN.unit;
  if (!ORDERS.includes(p.order)) p.order = DEFAULT_PATTERN.order;
  if (!FOLDS.includes(p.fold)) p.fold = DEFAULT_PATTERN.fold;
  return p;
}

/**
 * Sidebar order as pattern groups: every `FixtureGroup` (depth-first) with
 * its direct fixture children as one entry, placed before its subgroups;
 * every fixture outside a group on its own. Linked members
 * (`FixtureGroup.links`) are ignored: each fixture belongs to exactly one
 * pattern group, its primary one.
 */
export function sidebarPatternGroups(nodes: readonly SceneNode[]): PatternGroup[] {
  const out: PatternGroup[] = [];
  const walkGroup = (group: FixtureGroup) => {
    const direct = group.children.filter(c => !(c instanceof FixtureGroup)).map(c => c.id);
    if (direct.length) out.push({ fixtureIds: direct });
    for (const c of group.children) if (c instanceof FixtureGroup) walkGroup(c);
  };
  for (const node of nodes) {
    if (node instanceof FixtureGroup) walkGroup(node);
    else out.push({ fixtureIds: [node.id] });
  }
  return out;
}

// ── Folding ──────────────────────────────────────────────────────────────────

/** Units lit at once by the `random` fold (≥ 1, whole number). */
export function patternLit(pattern: Pick<MotionPattern, 'lit'>): number {
  const lit = pattern.lit;
  return typeof lit === 'number' && Number.isFinite(lit) ? Math.max(1, Math.round(lit)) : 1;
}

/**
 * Random fold: deals the ranks into seeded random steps of `lit` each
 * (rank r → ⌊perm[r] / lit⌋, ⌈count / lit⌉ steps).
 */
export function randomFold(resolved: ResolvedRanks, seed: number, lit: number): ResolvedRanks {
  const n = Math.max(1, Math.round(lit));
  const perm = permutation(resolved.rankCount, seed);
  const ranks: Record<string, number> = {};
  for (const [k, r] of Object.entries(resolved.ranks)) ranks[k] = Math.floor(perm[r]! / n);
  return { ranks, rankCount: Math.ceil(resolved.rankCount / n) };
}

/**
 * Folds compact ranks: every n-th (rank mod n), pairs (1-1-2-2), halves, or
 * random (`randomFold` with `random.seed` / `random.lit`, default 1 / 1).
 */
export function foldRanks(resolved: ResolvedRanks, fold: PatternFold, random?: { seed: number; lit: number }): ResolvedRanks {
  const { rankCount } = resolved;
  if (fold === 'random') return randomFold(resolved, random?.seed ?? 1, random?.lit ?? 1);
  let map: (r: number) => number;
  let count: number;
  if (fold === 'pairs') {
    map = r => Math.floor(r / 2) % 2;
    count = Math.min(2, Math.ceil(rankCount / 2));
  }
  else if (fold === 'halves') {
    const half = Math.ceil(rankCount / 2);
    map = r => (r < half ? 0 : 1);
    count = Math.min(2, rankCount);
  }
  else {
    const n = Math.max(1, Math.round(fold));
    if (n <= 1) return resolved;
    map = r => r % n;
    count = Math.min(n, rankCount);
  }
  const ranks: Record<string, number> = {};
  for (const [k, r] of Object.entries(resolved.ranks)) ranks[k] = map(r);
  return { ranks, rankCount: count };
}

// ── Resolution ───────────────────────────────────────────────────────────────

/** One resolved rank (0-based, folded) on a fixture or head. */
export interface PatternRankEntry extends RankTarget {
  rank: number;
}

/** Folded ranks of a pattern segment as sent in packet 0x17. */
export interface PatternRanks {
  entries: PatternRankEntry[];
  rankCount: number;
}

const EMPTY: PatternRanks = { entries: [], rankCount: 0 };

/** The effect's fixtures in fixture-list (patch) order. */
function effectFixtures(effect: Effect, fixtures: readonly PatternFixture[]): PatternFixture[] {
  const ids = new Set(effect.fixtureIds.map(String));
  return fixtures.filter(f => ids.has(String(f.id)));
}

/** Drawn line, else the main axis of the targeted fixtures. */
function effectiveLine(pattern: MotionPattern, targeted: readonly PatternFixture[]): { from: Vec2; to: Vec2 } {
  if (pattern.line) return pattern.line;
  const axis = analyzeSelection(targeted.map(f => ({ x: f.fixturePosition.x, y: f.fixturePosition.y }))).axis;
  return { from: axis.a, to: axis.b };
}

/** Line in the frame of every container (the reference container's view of the drawn line). */
function partitionLine(pattern: MotionPattern, partitions: readonly PatternPartition[]) {
  const line = pattern.line;
  if (!line) return () => undefined;
  const ref = referencePartition(partitions, line.from);
  const framed = ref?.frame ? { a: toFrame(ref.frame, line.from), b: toFrame(ref.frame, line.to) } : undefined;
  const world = { a: line.from, b: line.to };
  return (p: PatternPartition) => (p.frame ? framed : world);
}

/** Explicit rank of a unit: the lowest of its rank keys, else its head template. */
function explicitRank(
  unit: PatternUnitItem,
  ranks: Readonly<Record<string, number>>,
  templates: Map<number, Map<number, number>> | null,
  headCount: (id: string) => number,
): number | undefined {
  const own = unit.rankKeys.map(k => ranks[k]).filter((r): r is number => typeof r === 'number' && Number.isFinite(r));
  if (own.length) return Math.min(...own);
  if (!templates) return undefined;
  const k = parseHeadKey(unit.key);
  return k ? templates.get(headCount(k.fixtureId))?.get(k.head) : undefined;
}

/** Ranks of one partition by its order source; explicit ranks resolve like `drawn`. */
function orderPartition(
  units: readonly PatternUnitItem[],
  pattern: MotionPattern,
  line: { a: Vec2; b: Vec2 } | undefined,
  explicit: Record<string, number>,
): ResolvedRanks {
  const points: OrderPoint[] = units.map(u => ({ id: u.key, x: u.x, y: u.y }));
  // Random: every unit on its own, dealt into random steps by `randomFold`.
  if (pattern.fold === 'random') return { ranks: Object.fromEntries(points.map((p, i) => [String(p.id), i])), rankCount: points.length };
  if (Object.keys(explicit).length > 0 || pattern.order === 'drawn') {
    // Heads cluster by their own pitch, not by the gaps between fixtures.
    const spacing: RankSpacing = pattern.unit === 'head' ? 'every' : 'robust';
    // A line starting inside the partition orders both sides symmetrically.
    const mirror = !!line && lineStartsInside(points, line.a, line.b, spacing);
    return resolveRanks({ order: { ranks: explicit, line, mirror, snap: DEFAULT_SNAP } }, points, spacing);
  }
  // Patch order: the fixture list / sidebar order.
  const ranks: Record<string, number> = {};
  points.forEach((p, i) => (ranks[String(p.id)] = i));
  return { ranks, rankCount: points.length };
}

/** Space unit: every head ranked by its shape cell. */
function spaceRanks(pattern: MotionPattern, targeted: readonly PatternFixture[]): PatternRanks {
  const { from, to } = effectiveLine(pattern, targeted);
  const cell = cellSize(pattern.cell, from, to);
  const shape = pattern.shape ?? DEFAULT_SHAPE;
  const cells = new Map<string, number>();
  const targets = new Map<string, RankTarget>();
  for (const f of targeted) {
    headsOf(f).forEach((h, i) => {
      const key = patternHeadKey(f.id, i);
      cells.set(key, shapeCell(shape, h, from, to, cell, sectorCount(pattern.sectors)));
      targets.set(key, { fixtureId: f.id, head: i });
    });
  }
  const folded = foldRanks(cellRanks(cells), pattern.fold, { seed: pattern.seed ?? 1, lit: patternLit(pattern) });
  const entries = [...targets].map(([k, t]) => ({ ...t, rank: folded.ranks[k]! }));
  return { entries, rankCount: folded.rankCount };
}

/**
 * Folded ranks (0-based) of a pattern segment over the effect's fixtures,
 * per fixture (`head` null) or per head. Non-pattern segments give none.
 */
export function patternRanks(
  effect: Effect,
  segment: MotionSegment,
  fixtures: readonly PatternFixture[],
  groups: readonly PatternGroup[] = [],
): PatternRanks {
  if (segment.kind !== 'pattern') return EMPTY;
  const targeted = effectFixtures(effect, fixtures);
  if (targeted.length === 0) return EMPTY;
  const pattern = patternOf(segment);
  if (pattern.unit === 'space') return spaceRanks(pattern, targeted);

  const partitions = patternPartitions(pattern, targeted, groups);
  const lineOf = partitionLine(pattern, partitions);
  const ranks = pattern.ranks ?? {};
  const counts = new Map(targeted.map(f => [String(f.id), headsOf(f).length] as const));
  const templates = pattern.unit === 'head' && pattern.repeat === 'container' ? headTemplates(ranks, targeted) : null;
  const entries: PatternRankEntry[] = [];
  let rankCount = 0;
  for (const [index, p] of partitions.entries()) {
    if (p.units.length === 0) continue;
    const explicit: Record<string, number> = {};
    for (const u of p.units) {
      // Templates only fill fixture containers (single heads have no head order of their own).
      const r = explicitRank(u, ranks, p.frame ? templates : null, id => counts.get(id) ?? 1);
      if (r !== undefined) explicit[u.key] = r;
    }
    // Every container draws its own random steps (seed mixed with its index).
    const random = { seed: ((pattern.seed ?? 1) + index * 0x9e3779b1) >>> 0, lit: patternLit(pattern) };
    const folded = foldRanks(orderPartition(p.units, pattern, lineOf(p), explicit), pattern.fold, random);
    for (const u of p.units) for (const t of u.targets) entries.push({ ...t, rank: folded.ranks[u.key]! });
    rankCount = Math.max(rankCount, folded.rankCount);
  }
  return { entries, rankCount };
}

/**
 * Units of the largest partition (the most a `random` fold can light at
 * once): groups, fixtures, heads per container, or cells of a space pattern.
 */
export function patternUnitCount(
  effect: Effect,
  segment: MotionSegment,
  fixtures: readonly PatternFixture[],
  groups: readonly PatternGroup[] = [],
): number {
  if (segment.kind !== 'pattern') return 0;
  const targeted = effectFixtures(effect, fixtures);
  const pattern = patternOf(segment);
  if (pattern.unit === 'space') {
    const { from, to } = effectiveLine(pattern, targeted);
    const cell = cellSize(pattern.cell, from, to);
    const shape = pattern.shape ?? DEFAULT_SHAPE;
    const sectors = sectorCount(pattern.sectors);
    return new Set(targeted.flatMap(f => headsOf(f).map(h => shapeCell(shape, h, from, to, cell, sectors)))).size;
  }
  return Math.max(0, ...patternPartitions(pattern, targeted, groups).map(p => p.units.length));
}

/** Canvas numbers (1-based, after folding) by fixture id or head key (`patternHeadKey`). */
export function patternNumbers(
  effect: Effect,
  segment: MotionSegment,
  fixtures: readonly PatternFixture[],
  groups: readonly PatternGroup[] = [],
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const e of patternRanks(effect, segment, fixtures, groups).entries) {
    out[e.head === null ? String(e.fixtureId) : patternHeadKey(e.fixtureId, e.head)] = e.rank + 1;
  }
  return out;
}

/**
 * Copies of the drawn line in every other container (approved UX S-A
 * ghost arrows), in normalized world; empty without repeat or line.
 */
export function patternGhostLines(
  effect: Effect,
  segment: MotionSegment,
  fixtures: readonly PatternFixture[],
  groups: readonly PatternGroup[] = [],
): { from: Vec2; to: Vec2 }[] {
  const pattern = patternOf(segment);
  if (segment.kind !== 'pattern' || !pattern.line || pattern.repeat !== 'container') return [];
  if (pattern.unit !== 'head' && pattern.unit !== 'fixture') return [];
  const partitions = patternPartitions(pattern, effectFixtures(effect, fixtures), groups);
  const ref = referencePartition(partitions, pattern.line.from);
  if (!ref?.frame) return [];
  const a = toFrame(ref.frame, pattern.line.from);
  const b = toFrame(ref.frame, pattern.line.to);
  return partitions.filter(p => p.frame && p !== ref).map(p => ({ from: fromFrame(p.frame!, a), to: fromFrame(p.frame!, b) }));
}

/** Line and cell size of a space pattern (grid and cell handle on the canvas). */
export function patternSpace(
  effect: Effect,
  segment: MotionSegment,
  fixtures: readonly PatternFixture[],
): { from: Vec2; to: Vec2; cell: number; shape: PatternShape; sectors: number } | null {
  const pattern = patternOf(segment);
  if (segment.kind !== 'pattern' || pattern.unit !== 'space') return null;
  const { from, to } = effectiveLine(pattern, effectFixtures(effect, fixtures));
  return { from, to, cell: cellSize(pattern.cell, from, to), shape: pattern.shape ?? DEFAULT_SHAPE, sectors: sectorCount(pattern.sectors) };
}

/**
 * Approved UX S-A: a line with both ends inside one multi-head fixture
 * orders the heads inside each fixture; a line leaving it while heads
 * repeat per fixture orders the heads across the rig. Space and lineless
 * patterns stay as they are. `switched` names the new repeat, if any.
 */
export function autoPatternRepeat(pattern: MotionPattern, fixtures: readonly PatternFixture[]): { pattern: MotionPattern; switched: PatternRepeat | null } {
  if (!pattern.line || pattern.unit === 'space') return { pattern, switched: null };
  const inside = !!fixtureHoldingLine(fixtures, pattern.line.from, pattern.line.to);
  const perFixture = pattern.unit === 'head' && pattern.repeat === 'container';
  if (inside && !perFixture) return { pattern: { ...pattern, unit: 'head', repeat: 'container' }, switched: 'container' };
  if (!inside && perFixture) return { pattern: { ...pattern, repeat: 'rig' }, switched: 'rig' };
  return { pattern, switched: null };
}

// ── Edits (return a new segment) ─────────────────────────────────────────────

/** Pattern without explicit ranks. */
function withoutRanks(seg: MotionSegment): MotionPattern {
  const { ranks: _r, ...rest } = patternOf(seg);
  return rest;
}

/** A new random seed (u32). */
export function newPatternSeed(): number {
  return Math.floor(Math.random() * 0xffffffff) >>> 0;
}

/** Chooses the order source (Drawn, Patch order); clears explicit ranks. */
export function setPatternOrder(seg: MotionSegment, order: PatternOrder): MotionSegment {
  return { ...seg, pattern: { ...withoutRanks(seg), order } };
}

/**
 * Sets the fold (one by one, every 2nd / 3rd / 4th, pairs, halves, random).
 * `random` always draws a new seed: choosing Random again reshuffles.
 */
export function setPatternFold(seg: MotionSegment, fold: PatternFold, seed: number = newPatternSeed()): MotionSegment {
  const pattern: MotionPattern = { ...patternOf(seg), fold };
  if (fold === 'random') pattern.seed = seed;
  return { ...seg, pattern };
}

/** Sector count of the `sectors` shape (clamped to 2 … 32). */
export function setPatternSectors(seg: MotionSegment, sectors: number): MotionSegment {
  return { ...seg, pattern: { ...patternOf(seg), sectors: sectorCount(sectors) } };
}

/** Units lit at once by the `random` fold (whole number ≥ 1). */
export function setPatternLit(seg: MotionSegment, lit: number): MotionSegment {
  return { ...seg, pattern: { ...patternOf(seg), lit: Math.max(1, Math.round(lit)) } };
}

/** Chooses the unit and its repeat ("Step by"); clears explicit ranks (their keys change meaning). */
export function setPatternUnit(seg: MotionSegment, unit: PatternUnit, repeat: PatternRepeat = 'rig'): MotionSegment {
  const pattern: MotionPattern = { ...withoutRanks(seg), unit };
  if (repeat === 'container' && (unit === 'head' || unit === 'fixture')) pattern.repeat = 'container';
  else delete pattern.repeat;
  return { ...seg, pattern };
}

/** Chooses the cell shape of the space unit. */
export function setPatternShape(seg: MotionSegment, shape: PatternShape): MotionSegment {
  return { ...seg, pattern: { ...patternOf(seg), shape } };
}

/** Sets the cell size of the space unit (normalized world units). */
export function setPatternCell(seg: MotionSegment, cell: number): MotionSegment {
  return { ...seg, pattern: { ...patternOf(seg), cell } };
}

/**
 * Pattern tool / a line drawn during Reassign / a dragged line end: orders
 * by projection on the line (drawn order), clears explicit ranks.
 */
export function setPatternLine(seg: MotionSegment, from: Vec2, to: Vec2): MotionSegment {
  return { ...seg, pattern: { ...withoutRanks(seg), order: 'drawn', line: { from: { ...from }, to: { ...to } } } };
}

/** Commits a Reassign session's ranks (by fixture id or head key; empty = back to the order source). */
export function setPatternRanks(seg: MotionSegment, ranks: Record<string, number>): MotionSegment {
  const rest = withoutRanks(seg);
  return { ...seg, pattern: Object.keys(ranks).length ? { ...rest, ranks: { ...ranks } } : rest };
}

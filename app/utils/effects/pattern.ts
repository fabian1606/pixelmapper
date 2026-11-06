/**
 * Pattern motion order (effect-editor plan §4.6 "Pattern", Phase 5).
 *
 * The order of a `pattern` segment is resolved here, never in the engine:
 * ranks per fixture from the order source (drawn line with symmetry
 * detection, patch order, sidebar groups, seeded random), explicit ranks of
 * a Reassign session first, then folded by `every` (rank mod every →
 * 1-2-1-2 …). `buildEffectsBin` sends the folded ranks in packet 0x17; the
 * canvas shows `patternNumbers` (1-based) on the fixtures.
 */
import type { SceneNode } from '~/utils/engine/core/group';
import { FixtureGroup } from '~/utils/engine/core/group';
import { compactRanks, DEFAULT_SNAP, lineStartsInside, resolveRanks } from '~/utils/engine/distribution/order';
import type { OrderPoint, ResolvedRanks } from '~/utils/engine/distribution/order';
import { permutation } from '~/utils/engine/distribution/sample';
import type { Effect, MotionPattern, MotionSegment, PatternEvery, PatternOrder, Vec2 } from './types';

// ── Inputs ───────────────────────────────────────────────────────────────────

/** A fixture as seen by the pattern order (`Fixture` satisfies it). */
export interface PatternFixture {
  id: string | number;
  /** Normalized world position. */
  fixturePosition: Vec2;
}

/** One sidebar group (or a lone fixture) in sidebar order; its fixtures share a number. */
export interface PatternGroup {
  fixtureIds: readonly (string | number)[];
}

/** Default pattern of a new segment (approved UX: drawn order, every 2nd). */
export const DEFAULT_PATTERN: Readonly<MotionPattern> = { order: 'drawn', every: 2 };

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

// ── Resolution ───────────────────────────────────────────────────────────────

/** The effect's fixtures in fixture-list (patch) order as order points. */
function effectPoints(effect: Effect, fixtures: readonly PatternFixture[]): OrderPoint[] {
  const ids = new Set(effect.fixtureIds.map(String));
  return fixtures
    .filter(f => ids.has(String(f.id)))
    .map(f => ({ id: f.id, x: f.fixturePosition.x, y: f.fixturePosition.y }));
}

/** Ranks by projection on the drawn line (or the main axis), explicit ranks first. */
function drawnRanks(pattern: MotionPattern, points: readonly OrderPoint[]): ResolvedRanks {
  const line = pattern.line ? { a: pattern.line.from, b: pattern.line.to } : undefined;
  // A line starting inside the rig orders both sides symmetrically.
  const mirror = !!line && lineStartsInside(points, line.a, line.b);
  return resolveRanks({ order: { ranks: pattern.ranks ?? {}, line, mirror, snap: DEFAULT_SNAP } }, points);
}

/** Ranks by sidebar group; fixtures in no group follow, one rank each. */
function groupRanks(points: readonly OrderPoint[], groups: readonly PatternGroup[]): ResolvedRanks {
  const ranks: Record<string, number> = {};
  const targeted = new Set(points.map(p => String(p.id)));
  let next = 0;
  for (const g of groups) {
    const members = g.fixtureIds.map(String).filter(id => targeted.has(id) && ranks[id] === undefined);
    if (members.length === 0) continue;
    for (const id of members) ranks[id] = next;
    next++;
  }
  for (const p of points) if (ranks[String(p.id)] === undefined) ranks[String(p.id)] = next++;
  return compactRanks(ranks);
}

/**
 * Unfolded ranks (0-based, compact) of the effect's fixtures. Explicit
 * `pattern.ranks` (Reassign) override every order source: they resolve like
 * `drawn`, fixtures without one are placed by the line / main axis.
 */
export function resolvePatternOrder(
  pattern: MotionPattern,
  points: readonly OrderPoint[],
  groups: readonly PatternGroup[] = [],
): ResolvedRanks {
  if (points.length === 0) return { ranks: {}, rankCount: 0 };
  const hasExplicit = !!pattern.ranks && Object.keys(pattern.ranks).length > 0;
  if (hasExplicit || pattern.order === 'drawn') return drawnRanks(pattern, points);
  if (pattern.order === 'groups') return groupRanks(points, groups);
  const ranks: Record<string, number> = {};
  if (pattern.order === 'random') {
    const perm = permutation(points.length, pattern.seed ?? 1);
    points.forEach((p, i) => (ranks[String(p.id)] = perm[i]!));
  }
  else {
    // Patch order: the fixture list order.
    points.forEach((p, i) => (ranks[String(p.id)] = i));
  }
  return compactRanks(ranks);
}

/** Folds ranks by `every` (rank mod every); 1 keeps them one by one. */
export function foldRanks(resolved: ResolvedRanks, every: number): ResolvedRanks {
  const n = Math.max(1, Math.round(every));
  if (n <= 1) return resolved;
  const ranks: Record<string, number> = {};
  for (const [k, r] of Object.entries(resolved.ranks)) ranks[k] = r % n;
  return { ranks, rankCount: Math.min(n, resolved.rankCount) };
}

/**
 * Folded ranks (0-based) of a pattern segment over the effect's fixtures,
 * as sent in packet 0x17. Non-pattern segments give no ranks.
 */
export function patternRanks(
  effect: Effect,
  segment: MotionSegment,
  fixtures: readonly PatternFixture[],
  groups: readonly PatternGroup[] = [],
): ResolvedRanks {
  if (segment.kind !== 'pattern') return { ranks: {}, rankCount: 0 };
  const pattern = segment.pattern ?? DEFAULT_PATTERN;
  return foldRanks(resolvePatternOrder(pattern, effectPoints(effect, fixtures), groups), pattern.every);
}

/** Canvas numbers (1-based, after folding: 1-2-1-2 …) by fixture id (string keys). */
export function patternNumbers(
  effect: Effect,
  segment: MotionSegment,
  fixtures: readonly PatternFixture[],
  groups: readonly PatternGroup[] = [],
): Record<string, number> {
  const { ranks } = patternRanks(effect, segment, fixtures, groups);
  const out: Record<string, number> = {};
  for (const [k, r] of Object.entries(ranks)) out[k] = r + 1;
  return out;
}

// ── Edits (return a new segment) ─────────────────────────────────────────────

/** The segment's pattern (defaults when absent). */
function patternOf(seg: MotionSegment): MotionPattern {
  return seg.pattern ?? { ...DEFAULT_PATTERN };
}

/** A new random seed (u32). */
export function newPatternSeed(): number {
  return Math.floor(Math.random() * 0xffffffff) >>> 0;
}

/**
 * Chooses the order source. Clears explicit ranks; `random` always draws a
 * new seed (choosing Random again reshuffles).
 */
export function setPatternOrder(seg: MotionSegment, order: PatternOrder, seed: number = newPatternSeed()): MotionSegment {
  const { ranks: _r, ...rest } = patternOf(seg);
  const pattern: MotionPattern = { ...rest, order };
  if (order === 'random') pattern.seed = seed;
  return { ...seg, pattern };
}

/** Sets the fold (one by one, every 2nd / 3rd / 4th). */
export function setPatternEvery(seg: MotionSegment, every: PatternEvery): MotionSegment {
  return { ...seg, pattern: { ...patternOf(seg), every } };
}

/**
 * Pattern tool / a line drawn during Reassign: orders by projection on the
 * line (drawn order), clears explicit ranks.
 */
export function setPatternLine(seg: MotionSegment, from: Vec2, to: Vec2): MotionSegment {
  const { ranks: _r, ...rest } = patternOf(seg);
  return { ...seg, pattern: { ...rest, order: 'drawn', line: { from: { ...from }, to: { ...to } } } };
}

/** Commits a Reassign session's ranks (by fixture id; empty = back to the order source). */
export function setPatternRanks(seg: MotionSegment, ranks: Record<string, number>): MotionSegment {
  const { ranks: _r, ...rest } = patternOf(seg);
  return { ...seg, pattern: Object.keys(ranks).length ? { ...rest, ranks: { ...ranks } } : rest };
}

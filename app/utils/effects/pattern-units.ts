/**
 * Pattern units and containers (approved UX U-A + S-A, plan §4.7), pure.
 *
 * A pattern numbers *units*: sidebar groups, whole fixtures or single
 * heads. Units live in *partitions*, the places where the order restarts:
 * one partition for the whole rig, or one per container (heads inside each
 * fixture, fixtures inside each group). A container partition measures its
 * units in its own normalized frame, so one drawn line orders every
 * container the same way (the line is read in the frame of the container it
 * starts in, the reference). The `space` unit is resolved in
 * `pattern-shapes.ts`.
 */
import type { MotionPattern, Vec2 } from './types';

// ── Inputs ───────────────────────────────────────────────────────────────────

/** One head of a fixture: world position and position in the fixture's own (unrotated) frame. */
export interface PatternHead {
  /** Normalized world position. */
  x: number;
  y: number;
  /** Offset from `fixturePosition`, rotated back by the fixture rotation (normalized world units). */
  lx: number;
  ly: number;
}

/** A fixture as seen by the pattern order (`patternFixture` builds one from a `Fixture`). */
export interface PatternFixture {
  id: string | number;
  /** Normalized world position. */
  fixturePosition: Vec2;
  /** Degrees (absent = 0). */
  rotation?: number;
  /** Heads in beam order (absent = one head at `fixturePosition`). */
  heads?: readonly PatternHead[];
}

/** One sidebar group (or a lone fixture) in sidebar order; its fixtures share a number. */
export interface PatternGroup {
  fixtureIds: readonly (string | number)[];
}

/** What one rank lands on: a whole fixture (`head` null) or one head. */
export interface RankTarget {
  fixtureId: string | number;
  head: number | null;
}

/** One numbered unit, positioned in its partition's frame. */
export interface PatternUnitItem {
  /** Point id for rank resolution and the key of `patternNumbers`. */
  key: string;
  x: number;
  y: number;
  targets: RankTarget[];
  /** Keys of `MotionPattern.ranks` that give this unit an explicit rank (the lowest wins). */
  rankKeys: string[];
}

/**
 * Normalized frame of a container: world → `(R(−rotation)(p − origin) − center) / scale`.
 * `null` frames measure in normalized world units.
 */
export interface ContainerFrame {
  origin: Vec2;
  /** Degrees. */
  rotation: number;
  center: Vec2;
  scale: number;
  /** Padded world bounds (reference detection, "line inside one fixture"). */
  bounds: { min: Vec2; max: Vec2 };
}

/** Units that share one order. */
export interface PatternPartition {
  units: PatternUnitItem[];
  frame: ContainerFrame | null;
}

// ── Constants ────────────────────────────────────────────────────────────────

/** Padding of a fixture's head bounds (normalized world, ≈ FIXTURE_RADIUS / WORLD_WIDTH). */
export const BOUNDS_PAD = 0.006;

// ── Keys and heads ───────────────────────────────────────────────────────────

/** Key of one head (Reassign ranks, canvas numbers). */
export function patternHeadKey(fixtureId: string | number, head: number): string {
  return `${fixtureId}#${head}`;
}

/** Fixture id and head index of a head key (null for a fixture key). */
export function parseHeadKey(key: string): { fixtureId: string; head: number } | null {
  const i = key.lastIndexOf('#');
  if (i < 0) return null;
  const head = Number(key.slice(i + 1));
  return Number.isInteger(head) && head >= 0 ? { fixtureId: key.slice(0, i), head } : null;
}

/** Heads of a fixture (one at its position when it has none). */
export function headsOf(f: PatternFixture): readonly PatternHead[] {
  return f.heads && f.heads.length > 0 ? f.heads : [{ x: f.fixturePosition.x, y: f.fixturePosition.y, lx: 0, ly: 0 }];
}

// ── Frames ───────────────────────────────────────────────────────────────────

/** Rotates `p` by `deg` degrees. */
function rotate(p: Vec2, deg: number): Vec2 {
  if (!deg) return p;
  const a = deg * (Math.PI / 180);
  const c = Math.cos(a);
  const s = Math.sin(a);
  return { x: p.x * c - p.y * s, y: p.x * s + p.y * c };
}

/** Bounding box of points. */
function bbox(points: readonly Vec2[]): { min: Vec2; max: Vec2 } {
  const min = { x: Infinity, y: Infinity };
  const max = { x: -Infinity, y: -Infinity };
  for (const p of points) {
    min.x = Math.min(min.x, p.x); min.y = Math.min(min.y, p.y);
    max.x = Math.max(max.x, p.x); max.y = Math.max(max.y, p.y);
  }
  return { min, max };
}

/** Padded bounds. */
function pad(b: { min: Vec2; max: Vec2 }, by: number): { min: Vec2; max: Vec2 } {
  return { min: { x: b.min.x - by, y: b.min.y - by }, max: { x: b.max.x + by, y: b.max.y + by } };
}

/** Frame of local points (`origin` + rotation map them to world). */
function frameOf(local: readonly Vec2[], world: readonly Vec2[], origin: Vec2, rotation: number): ContainerFrame {
  const b = bbox(local);
  const center = { x: (b.min.x + b.max.x) / 2, y: (b.min.y + b.max.y) / 2 };
  const scale = Math.max(b.max.x - b.min.x, b.max.y - b.min.y, 1e-6);
  return { origin, rotation, center, scale, bounds: pad(bbox(world), BOUNDS_PAD) };
}

/** Frame of a fixture: its heads in the fixture's own frame. */
export function fixtureFrame(f: PatternFixture): ContainerFrame {
  const heads = headsOf(f);
  return frameOf(heads.map(h => ({ x: h.lx, y: h.ly })), heads, f.fixturePosition, f.rotation ?? 0);
}

/** Frame of a group: its fixture positions, unrotated. */
function groupFrame(fixtures: readonly PatternFixture[]): ContainerFrame {
  const pts = fixtures.map(f => f.fixturePosition);
  return frameOf(pts, pts, { x: 0, y: 0 }, 0);
}

/** World → normalized container frame. */
export function toFrame(frame: ContainerFrame, p: Vec2): Vec2 {
  const l = rotate({ x: p.x - frame.origin.x, y: p.y - frame.origin.y }, -frame.rotation);
  return { x: (l.x - frame.center.x) / frame.scale, y: (l.y - frame.center.y) / frame.scale };
}

/** Normalized container frame → world. */
export function fromFrame(frame: ContainerFrame, n: Vec2): Vec2 {
  const w = rotate({ x: n.x * frame.scale + frame.center.x, y: n.y * frame.scale + frame.center.y }, frame.rotation);
  return { x: w.x + frame.origin.x, y: w.y + frame.origin.y };
}

/** True when `p` lies inside the frame's padded world bounds. */
export function insideFrame(frame: ContainerFrame, p: Vec2): boolean {
  const { min, max } = frame.bounds;
  return p.x >= min.x && p.x <= max.x && p.y >= min.y && p.y <= max.y;
}

/**
 * Reference partition of a line start: the container whose bounds hold
 * `from`, else the one with the nearest center. Null for rig partitions.
 */
export function referencePartition(partitions: readonly PatternPartition[], from: Vec2): PatternPartition | null {
  const framed = partitions.filter(p => p.frame);
  const hit = framed.find(p => insideFrame(p.frame!, from));
  if (hit) return hit;
  let best: PatternPartition | null = null;
  let bestD = Infinity;
  for (const p of framed) {
    const b = p.frame!.bounds;
    const d = Math.hypot((b.min.x + b.max.x) / 2 - from.x, (b.min.y + b.max.y) / 2 - from.y);
    if (d < bestD) { best = p; bestD = d; }
  }
  return best;
}

/**
 * Multi-head fixture whose padded head bounds hold both line ends (approved
 * UX S-A: such a line means "inside each fixture"), else null.
 */
export function fixtureHoldingLine(fixtures: readonly PatternFixture[], from: Vec2, to: Vec2): PatternFixture | null {
  for (const f of fixtures) {
    if (headsOf(f).length < 2) continue;
    const frame = fixtureFrame(f);
    if (insideFrame(frame, from) && insideFrame(frame, to)) return f;
  }
  return null;
}

// ── Partitions ───────────────────────────────────────────────────────────────

/** One unit per head of `f`, at world or (with `frame`) frame positions. */
function headUnits(f: PatternFixture, frame: ContainerFrame | null): PatternUnitItem[] {
  return headsOf(f).map((h, i) => {
    const p = frame ? toFrame(frame, h) : h;
    const key = patternHeadKey(f.id, i);
    return { key, x: p.x, y: p.y, targets: [{ fixtureId: f.id, head: i }], rankKeys: [key] };
  });
}

/** One unit for a whole fixture. */
function fixtureUnit(f: PatternFixture, frame: ContainerFrame | null): PatternUnitItem {
  const p = frame ? toFrame(frame, f.fixturePosition) : f.fixturePosition;
  const key = String(f.id);
  return { key, x: p.x, y: p.y, targets: [{ fixtureId: f.id, head: null }], rankKeys: [key] };
}

/**
 * Targeted fixtures split by sidebar group (fixtures in no group last, each
 * on its own). Also the texture `group` unit (`texture-units.ts`).
 */
export function byGroup(fixtures: readonly PatternFixture[], groups: readonly PatternGroup[]): PatternFixture[][] {
  const byId = new Map(fixtures.map(f => [String(f.id), f] as const));
  const used = new Set<string>();
  const out: PatternFixture[][] = [];
  for (const g of groups) {
    const members = g.fixtureIds.map(String).filter(id => byId.has(id) && !used.has(id));
    if (members.length === 0) continue;
    members.forEach(id => used.add(id));
    out.push(members.map(id => byId.get(id)!));
  }
  for (const f of fixtures) if (!used.has(String(f.id))) out.push([f]);
  return out;
}

/**
 * Partitions of a non-space pattern over the targeted fixtures (fixture
 * list order). Single-head fixtures in "heads in each fixture" form one
 * rig partition (open question 1 of the review: they follow the rig order).
 */
export function patternPartitions(
  pattern: Pick<MotionPattern, 'unit' | 'repeat'>,
  fixtures: readonly PatternFixture[],
  groups: readonly PatternGroup[],
): PatternPartition[] {
  const container = pattern.repeat === 'container';
  switch (pattern.unit) {
    case 'group': {
      const units = byGroup(fixtures, groups).map((members) => {
        const n = members.length;
        const x = members.reduce((s, f) => s + f.fixturePosition.x, 0) / n;
        const y = members.reduce((s, f) => s + f.fixturePosition.y, 0) / n;
        const ids = members.map(f => String(f.id));
        return { key: `g:${ids[0]}`, x, y, targets: members.map(f => ({ fixtureId: f.id, head: null })), rankKeys: ids };
      });
      return [{ units, frame: null }];
    }
    case 'head': {
      if (!container) return [{ units: fixtures.flatMap(f => headUnits(f, null)), frame: null }];
      const out: PatternPartition[] = [];
      const singles: PatternUnitItem[] = [];
      for (const f of fixtures) {
        if (headsOf(f).length < 2) singles.push(...headUnits(f, null));
        else {
          const frame = fixtureFrame(f);
          out.push({ units: headUnits(f, frame), frame });
        }
      }
      if (singles.length) out.push({ units: singles, frame: null });
      return out;
    }
    default: {
      if (!container) return [{ units: fixtures.map(f => fixtureUnit(f, null)), frame: null }];
      return byGroup(fixtures, groups).map((members) => {
        if (members.length < 2) return { units: members.map(f => fixtureUnit(f, null)), frame: null };
        const frame = groupFrame(members);
        return { units: members.map(f => fixtureUnit(f, frame)), frame };
      });
    }
  }
}

/**
 * Head-rank template of "heads in each fixture": explicit head ranks of one
 * fixture apply to every fixture with the same head count (by head index).
 */
export function headTemplates(ranks: Readonly<Record<string, number>>, fixtures: readonly PatternFixture[]): Map<number, Map<number, number>> {
  const counts = new Map(fixtures.map(f => [String(f.id), headsOf(f).length] as const));
  const out = new Map<number, Map<number, number>>();
  const owner = new Map<number, string>();
  for (const [key, rank] of Object.entries(ranks)) {
    const k = parseHeadKey(key);
    const count = k ? counts.get(k.fixtureId) : undefined;
    if (!k || count === undefined || count < 2) continue;
    // The first fixture with explicit ranks defines the template of its head count.
    if (owner.has(count) && owner.get(count) !== k.fixtureId) continue;
    owner.set(count, k.fixtureId);
    if (!out.has(count)) out.set(count, new Map());
    out.get(count)!.set(k.head, rank);
  }
  return out;
}

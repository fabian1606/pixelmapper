/**
 * Frame coordinates of layer content (preset-layers plan §2.2).
 *
 * A layer stores motion segments, texture areas and step gradients relative
 * to the bounding box of the fixtures it was built on (the *frame*): (0,0)
 * is the top-left, (1,1) the bottom-right corner of the box. Applying the
 * layer maps them onto the bounding box of the target fixtures, so a
 * travel drawn across one truss runs across any other truss.
 *
 * - The box is built from the fixtures' head positions (as the engine
 *   samples motion and as `gradient-bake.ts` bakes), projected onto the
 *   view face of each element (`view`, missing = top).
 * - Points map per axis (incl. the further expand `origins`); lengths
 *   (`radius`, `width`, `pattern.cell`) scale by the longer side of the
 *   box and a rotate's `twist` (turns per length) inversely; a texture
 *   area's size maps per axis (a box stays the same share of the rig); a
 *   texture's `arrow` ends map as points, its `cells` grid origin as a
 *   point and the cell size as a length (rotation kept).
 * - Degenerate boxes are padded so nothing divides by zero: a side shorter
 *   than `MIN_FRAME_SIZE` grows to the longer side (fixtures in a line get
 *   a square frame), and a box smaller than `MIN_FRAME_SIZE` on both sides
 *   (one fixture) becomes a `MIN_FRAME_SIZE` square around its center.
 */
import type { Fixture } from '~/utils/engine/core/fixture';
import { beamWorld3, fixtureOrigin3 } from '~/utils/geometry/fixture-world-3d';
import { project, viewFaceOrDefault, type ViewFace } from '~/utils/views/view-faces';
import type { Effect, MotionSegment, StepGradient, Texture, Vec2 } from '~/utils/effects/types';
import { idKey } from './category-channels';

// ── Types ────────────────────────────────────────────────────────────────────

/** Bounding box of a fixture set on one face (normalized world units). */
export interface LayerFrame {
  /** Top-left corner. */
  x: number;
  y: number;
  /** Padded width and height (> 0). */
  w: number;
  h: number;
  /** Longer side, the scale of lengths. */
  scale: number;
}

/** Frame of a fixture set per view face, computed lazily. */
export type FrameResolver = (face: ViewFace) => LayerFrame;

/** Direction of a mapping. */
export type FrameDirection = 'to-frame' | 'from-frame';

// ── Constants ────────────────────────────────────────────────────────────────

/** Smallest frame side (normalized world, ≈ 8 fixture radii). */
export const MIN_FRAME_SIZE = 0.05;

// ── Building frames ──────────────────────────────────────────────────────────

/** Running bounds while scanning head positions (no per-point allocation). */
interface Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** Extends `b` by the heads of `f` projected onto `face`. */
function addFixture(b: Bounds, f: Fixture, face: ViewFace): void {
  const add = (x: number, y: number) => {
    if (x < b.minX) b.minX = x;
    if (y < b.minY) b.minY = y;
    if (x > b.maxX) b.maxX = x;
    if (y > b.maxY) b.maxY = y;
  };
  const beams = f.beams ?? [];
  if (beams.length === 0) {
    if (face === 'top') add(f.fixturePosition.x, f.fixturePosition.y);
    else {
      const p = project(face, fixtureOrigin3(f));
      add(p.u, p.v);
    }
    return;
  }
  for (const beam of beams) {
    const p3 = beamWorld3(f, beam);
    if (face === 'top') add(p3.x, p3.y);
    else {
      const p = project(face, p3);
      add(p.u, p.v);
    }
  }
}

/** Pads a bounds box into a frame (see the file header for the rules). */
function padFrame(b: Bounds): LayerFrame {
  // No points at all: the unit square (identity mapping).
  if (b.minX > b.maxX) return { x: 0, y: 0, w: 1, h: 1, scale: 1 };
  let w = b.maxX - b.minX;
  let h = b.maxY - b.minY;
  let x = b.minX;
  let y = b.minY;
  const longer = Math.max(w, h, MIN_FRAME_SIZE);
  // A padded side grows around its center; an unpadded one keeps its exact corner.
  if (w < MIN_FRAME_SIZE) {
    x = (b.minX + b.maxX) / 2 - longer / 2;
    w = longer;
  }
  if (h < MIN_FRAME_SIZE) {
    y = (b.minY + b.maxY) / 2 - longer / 2;
    h = longer;
  }
  return { x, y, w, h, scale: Math.max(w, h) };
}

/** Frame of `fixtures` on one face. */
export function frameOfFixtures(fixtures: readonly Fixture[], face: ViewFace = 'top'): LayerFrame {
  const b: Bounds = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const f of fixtures) addFixture(b, f, face);
  return padFrame(b);
}

/**
 * Lazy per-face frames of a fixture set: each face is computed once on
 * first use (most layers only use `top`).
 */
export function createFrameResolver(fixtures: readonly Fixture[]): FrameResolver {
  const cache = new Map<ViewFace, LayerFrame>();
  return (face) => {
    let frame = cache.get(face);
    if (!frame) cache.set(face, (frame = frameOfFixtures(fixtures, face)));
    return frame;
  };
}

/** The fixtures of `ids` that exist in `byId`, in `ids` order. */
export function pickFixtures(byId: ReadonlyMap<string, Fixture>, ids: readonly (string | number)[]): Fixture[] {
  const out: Fixture[] = [];
  for (const id of ids) {
    const f = byId.get(idKey(id));
    if (f) out.push(f);
  }
  return out;
}

// ── Point and length mapping ─────────────────────────────────────────────────

/** World point → frame coordinates. */
export function pointToFrame(frame: LayerFrame, p: Vec2): Vec2 {
  return { x: (p.x - frame.x) / frame.w, y: (p.y - frame.y) / frame.h };
}

/** Frame coordinates → world point. */
export function pointFromFrame(frame: LayerFrame, p: Vec2): Vec2 {
  return { x: frame.x + p.x * frame.w, y: frame.y + p.y * frame.h };
}

/** Maps a point in the given direction. */
function mapPoint(frame: LayerFrame, p: Vec2, dir: FrameDirection): Vec2 {
  return dir === 'to-frame' ? pointToFrame(frame, p) : pointFromFrame(frame, p);
}

/** Maps a length (scaled by the longer side) in the given direction. */
function mapLength(frame: LayerFrame, l: number, dir: FrameDirection): number {
  return dir === 'to-frame' ? l / frame.scale : l * frame.scale;
}

/** Maps a per-axis size (texture area) in the given direction. */
function mapSize(frame: LayerFrame, s: Vec2, dir: FrameDirection): Vec2 {
  return dir === 'to-frame' ? { x: s.x / frame.w, y: s.y / frame.h } : { x: s.x * frame.w, y: s.y * frame.h };
}

// ── Elements (mutate a copy owned by the caller) ─────────────────────────────

/**
 * Maps every coordinate field of a motion segment in place: `origin`,
 * `origins`, `target`, `radius`, `width`, `twist`, `pattern.line`,
 * `pattern.cell`. Drops `pattern.ranks` (keyed by fixture ids, meaningless
 * on another target).
 */
export function mapSegment(seg: MotionSegment, frames: FrameResolver, dir: FrameDirection): void {
  const frame = frames(viewFaceOrDefault(seg.view));
  seg.origin = mapPoint(frame, seg.origin, dir);
  if (seg.origins) seg.origins = seg.origins.map(p => mapPoint(frame, p, dir));
  if (seg.target) seg.target = mapPoint(frame, seg.target, dir);
  if (seg.radius !== undefined) seg.radius = mapLength(frame, seg.radius, dir);
  if (seg.width !== undefined) seg.width = mapLength(frame, seg.width, dir);
  // Turns per length: scales inversely (the spiral keeps its turns over the rig).
  if (seg.twist !== undefined) seg.twist = dir === 'to-frame' ? seg.twist * frame.scale : seg.twist / frame.scale;
  const pattern = seg.pattern;
  if (!pattern) return;
  if (pattern.line) pattern.line = { from: mapPoint(frame, pattern.line.from, dir), to: mapPoint(frame, pattern.line.to, dir) };
  if (pattern.cell !== undefined) pattern.cell = mapLength(frame, pattern.cell, dir);
  if (pattern.ranks) delete pattern.ranks;
}

/**
 * Maps a texture's geometry in place: `area` (center as a point, size per
 * axis), the `arrow` ends as points (noise patch size / wave wavelength
 * follow the rig), the `cells` grid origin as a point and its size as a
 * length (its rotation is kept).
 */
export function mapTexture(tex: Texture, frames: FrameResolver, dir: FrameDirection): void {
  if (!tex.area && !tex.arrow && !tex.cells) return;
  const frame = frames(viewFaceOrDefault(tex.view));
  if (tex.area) tex.area = { center: mapPoint(frame, tex.area.center, dir), size: mapSize(frame, tex.area.size, dir) };
  if (tex.arrow) tex.arrow = { from: mapPoint(frame, tex.arrow.from, dir), to: mapPoint(frame, tex.arrow.to, dir) };
  if (tex.cells) tex.cells = { ...tex.cells, origin: mapPoint(frame, tex.cells.origin, dir), size: mapLength(frame, tex.cells.size, dir) };
}

/** Maps a step gradient's line `from → to` in place. */
export function mapGradient(g: Pick<StepGradient, 'from' | 'to' | 'view'>, frames: FrameResolver, dir: FrameDirection): void {
  const frame = frames(viewFaceOrDefault(g.view));
  g.from = mapPoint(frame, g.from, dir);
  g.to = mapPoint(frame, g.to, dir);
}

/** Maps every element of an effect (segments, textures, gradients) in place. */
export function mapEffect(effect: Effect, frames: FrameResolver, dir: FrameDirection): void {
  for (const seg of effect.motion.items) mapSegment(seg, frames, dir);
  for (const tex of effect.texture.items) mapTexture(tex, frames, dir);
  if (effect.gradients) for (const g of effect.gradients) mapGradient(g, frames, dir);
}

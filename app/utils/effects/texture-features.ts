/**
 * Texture features (texture package 2026-12), pure: the effective value of
 * every new optional field of a `Texture` (absent = today's behaviour), the
 * default cell grid and arrows, and which controls a texture shows.
 *
 * - Unit (all kinds): what shares one value (`TextureUnit`).
 * - Noise: an arrow gives the patches a size (its length) and a drift
 *   direction; `params.drift` 0–1 is the drift speed. Without a stored
 *   arrow the patch size follows `coherence` as before (`noisePatchSize`).
 * - Sparkle: mode flash / dropout.
 * - Wave (stored kind `strobe`): shape hard / soft / pump and the offset
 *   between units none / random / alternate / direction.
 */
import type {
  SparkleMode,
  Texture,
  TextureArrow,
  TextureCells,
  TextureCellShape,
  TextureUnit,
  Vec2,
  WaveOffset,
  WaveShape,
} from './types';

// ── Constants ────────────────────────────────────────────────────────────────

/** Units in display order. */
export const TEXTURE_UNITS: readonly TextureUnit[] = ['pixel', 'fixture', 'group', 'all', 'cells'];
/** Cell shapes in display order. */
export const TEXTURE_CELL_SHAPES: readonly TextureCellShape[] = ['squares', 'voronoi', 'hex'];
/** Smallest cell size (normalized world units). */
export const MIN_CELL_SIZE = 0.01;
/** Shortest arrow (normalized world units): patch size / wavelength never reach 0. */
export const MIN_ARROW_LENGTH = 0.01;
/** Default cell size as a share of the rig's longer side (a 4 × 4 grid on a square rig). */
export const DEFAULT_CELL_SHARE = 0.25;
/** Default wave wavelength as a share of the rig's longer side. */
export const DEFAULT_WAVELENGTH_SHARE = 0.25;

// ── Effective values ─────────────────────────────────────────────────────────

/** Unit of a texture (absent = `pixel`). */
export function unitOf(t: Pick<Texture, 'unit'>): TextureUnit {
  return t.unit && TEXTURE_UNITS.includes(t.unit) ? t.unit : 'pixel';
}

/** Sparkle mode (absent = `flash`). */
export function sparkleModeOf(t: Pick<Texture, 'mode'>): SparkleMode {
  return t.mode === 'dropout' ? 'dropout' : 'flash';
}

/** Wave shape (absent = `hard`). */
export function waveShapeOf(t: Pick<Texture, 'shape'>): WaveShape {
  return t.shape === 'soft' || t.shape === 'pump' ? t.shape : 'hard';
}

/**
 * Wave offset: the stored one, else derived from `scatter` like before the
 * texture package (scatter > 0 = random phases, else all together).
 */
export function waveOffsetOf(t: Pick<Texture, 'offset' | 'params'>): WaveOffset {
  if (t.offset === 'none' || t.offset === 'random' || t.offset === 'alternate' || t.offset === 'direction') return t.offset;
  return (t.params.scatter ?? 0) > 0 ? 'random' : 'none';
}

/** Noise drift speed 0–1 (absent = 0). */
export function driftOf(t: Pick<Texture, 'params'>): number {
  const v = t.params.drift;
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
}

/** Cell shape of the `cells` unit (absent = `squares`). */
export function cellShapeOf(t: Pick<Texture, 'cells'>): TextureCellShape {
  const s = t.cells?.shape;
  return s && TEXTURE_CELL_SHAPES.includes(s) ? s : 'squares';
}

// ── Which controls show ──────────────────────────────────────────────────────

/** True when the texture's cells grid is used (unit `cells`). */
export function usesCells(t: Pick<Texture, 'unit'>): boolean {
  return unitOf(t) === 'cells';
}

/**
 * True when the texture's arrow does something: noise with patches
 * (coherence > 0), or a wave with the `direction` offset.
 */
export function usesArrow(t: Pick<Texture, 'kind' | 'params' | 'offset'>): boolean {
  if (t.kind === 'noise') return (t.params.coherence ?? 0) > 0;
  if (t.kind === 'strobe') return waveOffsetOf(t) === 'direction';
  return false;
}

// ── Geometry ─────────────────────────────────────────────────────────────────

/** Bounding box of points (unit square without points). */
export interface PointBox {
  min: Vec2;
  max: Vec2;
}

/** Bounding box of `points`; the unit square when empty. */
export function boxOf(points: readonly Vec2[]): PointBox {
  if (points.length === 0) return { min: { x: 0, y: 0 }, max: { x: 1, y: 1 } };
  const min = { x: Infinity, y: Infinity };
  const max = { x: -Infinity, y: -Infinity };
  for (const p of points) {
    min.x = Math.min(min.x, p.x); min.y = Math.min(min.y, p.y);
    max.x = Math.max(max.x, p.x); max.y = Math.max(max.y, p.y);
  }
  return { min, max };
}

/** Center of a box. */
export function boxCenter(b: PointBox): Vec2 {
  return { x: (b.min.x + b.max.x) / 2, y: (b.min.y + b.max.y) / 2 };
}

/** Longer side of a box (at least `MIN_ARROW_LENGTH × 10`, so one fixture still gets a usable size). */
export function boxScale(b: PointBox): number {
  return Math.max(b.max.x - b.min.x, b.max.y - b.min.y, MIN_ARROW_LENGTH * 10);
}

/**
 * Default cell grid over the rig: anchored at the rig's center, cells of a
 * quarter of its longer side, not rotated.
 */
export function defaultCells(points: readonly Vec2[], shape: TextureCellShape = 'squares', share = DEFAULT_CELL_SHARE): TextureCells {
  const box = boxOf(points);
  return { shape, origin: boxCenter(box), size: Math.max(MIN_CELL_SIZE, boxScale(box) * share) };
}

/**
 * Patch size of a noise without a stored arrow: the patch scale the engine
 * used before the texture package (`lerp(8, 2.5, coherence)` patches per
 * world unit), as a length.
 */
export function noisePatchSize(coherence: number): number {
  const c = Math.min(1, Math.max(0, coherence));
  return 1 / (8 + (2.5 - 8) * c);
}

/**
 * Arrow of a texture as drawn and sent: the stored one, else the default
 * (from the rig center along +x: noise = today's patch size, wave = a
 * quarter of the rig).
 */
export function effectiveArrow(t: Pick<Texture, 'kind' | 'params' | 'arrow'>, points: readonly Vec2[]): TextureArrow {
  if (t.arrow) return t.arrow;
  const box = boxOf(points);
  const from = boxCenter(box);
  const len = t.kind === 'noise' ? noisePatchSize(t.params.coherence ?? 0) : boxScale(box) * DEFAULT_WAVELENGTH_SHARE;
  return { from, to: { x: from.x + len, y: from.y } };
}

/** Length of an arrow (at least `MIN_ARROW_LENGTH`). */
export function arrowLength(a: TextureArrow): number {
  return Math.max(MIN_ARROW_LENGTH, Math.hypot(a.to.x - a.from.x, a.to.y - a.from.y));
}

/**
 * Arrow pointing at `angle` (radians, screen y down) with `share` × the
 * rig's longer side, centered on the rig (presets).
 */
export function arrowOverRig(points: readonly Vec2[], angle: number, share: number): TextureArrow {
  const box = boxOf(points);
  const c = boxCenter(box);
  const len = Math.max(MIN_ARROW_LENGTH, boxScale(box) * share);
  const dx = Math.cos(angle) * len / 2;
  const dy = Math.sin(angle) * len / 2;
  return { from: { x: c.x - dx, y: c.y - dy }, to: { x: c.x + dx, y: c.y + dy } };
}

/**
 * Pure edits of the texture features (texture package 2026-12) on an
 * `Effect`; every caller commits the result through `SetEffect` (one undo
 * step each). Choices that need something on the canvas create it right
 * away, like "In an area" creates its rectangle: unit Cells gets a default
 * grid over the rig, the wave offset Direction a default arrow. Both are
 * kept when the choice changes again.
 */
import { updateTexture } from './effect-edits';
import { defaultCells, effectiveArrow } from './texture-features';
import type { Effect, SparkleMode, Texture, TextureCellShape, TextureUnit, Vec2, WaveOffset, WaveShape } from './types';

/** Replaces a texture by id (fields absent in `next` are dropped, not kept). */
function replaceTexture(effect: Effect, next: Texture): Effect {
  return { ...effect, texture: { ...effect.texture, items: effect.texture.items.map(t => (t.id === next.id ? next : t)) } };
}

/**
 * Merges `patch` into a texture; keys set to `undefined` are removed (a
 * preset back to the `pixel` unit drops `unit` instead of storing undefined).
 */
export function patchTexture(effect: Effect, id: string, patch: Partial<Omit<Texture, 'id'>>): Effect {
  const t = effect.texture.items.find(it => it.id === id);
  if (!t) return effect;
  const next: Record<string, unknown> = { ...t, ...patch };
  for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
  return replaceTexture(effect, next as unknown as Texture);
}

/**
 * Sets a texture's unit. `points` = the effect's heads in the texture's face
 * (the default grid of Cells sits on them). `pixel` clears the field.
 */
export function setTextureUnit(effect: Effect, id: string, unit: TextureUnit, points: readonly Vec2[]): Effect {
  const t = effect.texture.items.find(it => it.id === id);
  if (!t) return effect;
  const next: Texture = { ...t, unit };
  if (unit === 'pixel') delete next.unit;
  if (unit === 'cells' && !t.cells) next.cells = defaultCells(points);
  return replaceTexture(effect, next);
}

/** Sets the cell shape of the Cells unit (a grid is created when missing). */
export function setTextureCellShape(effect: Effect, id: string, shape: TextureCellShape, points: readonly Vec2[]): Effect {
  const t = effect.texture.items.find(it => it.id === id);
  if (!t) return effect;
  return updateTexture(effect, id, { cells: t.cells ? { ...t.cells, shape } : defaultCells(points, shape) });
}

/** Sets the sparkle mode. */
export function setSparkleMode(effect: Effect, id: string, mode: SparkleMode): Effect {
  return updateTexture(effect, id, { mode });
}

/** Sets the wave shape. */
export function setWaveShape(effect: Effect, id: string, shape: WaveShape): Effect {
  return updateTexture(effect, id, { shape });
}

/**
 * Sets the wave offset. Direction stores the default arrow when the texture
 * has none (so the canvas and the engine agree on it).
 */
export function setWaveOffset(effect: Effect, id: string, offset: WaveOffset, points: readonly Vec2[]): Effect {
  const t = effect.texture.items.find(it => it.id === id);
  if (!t) return effect;
  return updateTexture(effect, id, offset === 'direction' && !t.arrow ? { offset, arrow: effectiveArrow(t, points) } : { offset });
}

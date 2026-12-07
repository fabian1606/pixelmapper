/**
 * Texture presets of every kind (texture package 2026-12), pure: the preset
 * shape, the lists per kind (noise in `noise-presets.ts`, sparkle and wave
 * in `sparkle-wave-presets.ts`), matching ("Custom" as soon as a matched
 * value deviates) and the patch a chosen preset applies.
 *
 * Matched: the kind's look params (noise: the five shape params; sparkle:
 * density, decay; wave: flash — only for the Hard shape), the unit (+ cell
 * shape for Cells), the sparkle mode, the wave shape and offset. Not
 * matched (set only): rate, drift, the arrow and the grid placement — like
 * the noise `rate` before. Choosing a noise preset also resets `rate` (8)
 * and `drift` (0) unless the preset sets them, so a look never inherits
 * the speed of the previous one.
 */
import { DEFAULT_CELL_SHARE, arrowOverRig, cellShapeOf, defaultCells, sparkleModeOf, unitOf, waveOffsetOf, waveShapeOf } from '~/utils/effects/texture-features';
import type { SparkleMode, Texture, TextureCellShape, TextureKind, TextureUnit, WaveOffset, WaveShape, Vec2 } from '~/utils/effects/types';
import type { SpeedConfig } from '~/utils/engine/types';
import { NOISE_PRESETS } from './noise-presets';
import { SPARKLE_PRESETS, WAVE_PRESETS } from './sparkle-wave-presets';

// ── Types ────────────────────────────────────────────────────────────────────

/** One preset of a texture kind. */
export interface TexturePreset {
  id: string;
  label: string;
  /** Matched params (see the file header). */
  params: Record<string, number>;
  /** Params set but not matched (rate, drift). */
  set?: Record<string, number>;
  /** Unit (absent = pixel); matched. */
  unit?: TextureUnit;
  /** Cell shape of the Cells unit; matched. */
  cellShape?: TextureCellShape;
  /** Cell size of a new grid as a share of the rig's longer side (absent = `DEFAULT_CELL_SHARE`). */
  cellShare?: number;
  /** Sparkle mode; matched (absent = flash). */
  mode?: SparkleMode;
  /** Wave shape; matched (absent = hard). */
  shape?: WaveShape;
  /** Wave offset; matched (absent = none). */
  offset?: WaveOffset;
  /** Arrow over the rig: direction in radians (screen), length as a share of the rig's longer side. */
  arrow?: { angle: number; share: number };
  /** Wave rate as a period in beats (time mode: Hz at 120 BPM). */
  rateBeats?: number;
}

// ── Lists ────────────────────────────────────────────────────────────────────

/** Presets of a kind. */
export function texturePresets(kind: TextureKind): readonly TexturePreset[] {
  return kind === 'noise' ? NOISE_PRESETS : kind === 'sparkle' ? SPARKLE_PRESETS : WAVE_PRESETS;
}

/** Look params a kind matches on. */
const MATCHED: Record<TextureKind, readonly string[]> = {
  noise: ['frequency', 'variation', 'coherence', 'sync', 'hardness'],
  sparkle: ['density', 'decay'],
  strobe: ['flash'],
};

/** Defaults a noise preset resets unless it sets them (see the header). */
const NOISE_RESET: Record<string, number> = { rate: 8, drift: 0 };
/** Tolerance of a matched param. */
const TOLERANCE = 0.005;

// ── Matching ─────────────────────────────────────────────────────────────────

/** True when `t` shows preset `p`. */
function matches(t: Texture, p: TexturePreset, defaults: Record<string, number>): boolean {
  if (unitOf(t) !== (p.unit ?? 'pixel')) return false;
  if (p.unit === 'cells' && cellShapeOf(t) !== (p.cellShape ?? 'squares')) return false;
  if (t.kind === 'sparkle' && sparkleModeOf(t) !== (p.mode ?? 'flash')) return false;
  if (t.kind === 'strobe') {
    if (waveShapeOf(t) !== (p.shape ?? 'hard') || waveOffsetOf(t) !== (p.offset ?? 'none')) return false;
  }
  // Flash only shapes a Hard wave.
  const keys = t.kind === 'strobe' && waveShapeOf(t) !== 'hard' ? [] : MATCHED[t.kind];
  return keys.every(k => Math.abs((t.params[k] ?? defaults[k] ?? 0) - (p.params[k] ?? defaults[k] ?? 0)) < TOLERANCE);
}

/** Id of the preset a texture shows, or null ("Custom"). `defaults` = the kind's default params. */
export function matchTexturePreset(t: Texture, defaults: Record<string, number> = {}): string | null {
  return texturePresets(t.kind).find(p => matches(t, p, defaults))?.id ?? null;
}

// ── Applying ─────────────────────────────────────────────────────────────────

/** Wave rate of a preset in the layer's unit (Hz at 120 BPM in time mode). */
export function presetRate(rateBeats: number, mode: SpeedConfig['mode']): number {
  return mode === 'time' ? Math.round((2 / rateBeats) * 100) / 100 : rateBeats;
}

/**
 * Patch of a chosen preset on `t`. `points` = the effect's heads in the
 * texture's face (arrow and a new grid sit on the rig), `mode` = the
 * texture layer's unit (wave rate).
 */
export function presetPatch(t: Texture, p: TexturePreset, points: readonly Vec2[], mode: SpeedConfig['mode']): Partial<Texture> {
  const params = { ...t.params, ...(t.kind === 'noise' ? NOISE_RESET : {}), ...p.params, ...p.set };
  if (p.rateBeats !== undefined) params.rate = presetRate(p.rateBeats, mode);
  const patch: Partial<Texture> = { params, presetId: p.id, unit: p.unit };
  if (p.unit === 'cells') {
    const shape = p.cellShape ?? 'squares';
    patch.cells = t.cells ? { ...t.cells, shape } : defaultCells(points, shape, p.cellShare ?? DEFAULT_CELL_SHARE);
  }
  if (p.arrow) patch.arrow = arrowOverRig(points, p.arrow.angle, p.arrow.share);
  if (t.kind === 'sparkle') patch.mode = p.mode ?? 'flash';
  if (t.kind === 'strobe') {
    patch.shape = p.shape ?? 'hard';
    patch.offset = p.offset ?? 'none';
  }
  return patch;
}

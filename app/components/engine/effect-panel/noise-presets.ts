/**
 * Noise presets of the Texture tab (approved UX 3B: NOISE preset dropdown).
 * The first seven are the five shared params of the `plugins/noise` presets
 * (the native port's reference values; Color Jitter is left out: it only
 * varies color, which a texture does not do). The texture package adds
 * looks that use the new abilities: Blobs (large drifting patches), Fire
 * (patches rising upwards — the existing Fire gained an arrow and drift)
 * and Mosaic (unit Cells: every cell flickers on its own). A preset shows
 * as "Custom" as soon as one matched value deviates (`texture-presets.ts`).
 */
import type { TexturePreset } from './texture-presets';

/** Params a noise preset matches on. */
export const NOISE_PARAM_KEYS = ['frequency', 'variation', 'coherence', 'sync', 'hardness'] as const;

export type NoiseParamKey = typeof NOISE_PARAM_KEYS[number];

/** One noise preset (the five params are required). */
export interface NoisePreset extends TexturePreset {
  params: Record<NoiseParamKey, number>;
}

/** Upwards on the canvas (screen y points down). */
const UP = -Math.PI / 2;

export const NOISE_PRESETS: NoisePreset[] = [
  { id: 'candle', label: 'Candle', params: { frequency: 0.5, variation: 1, coherence: 0, sync: 0, hardness: 0.2 } },
  { id: 'twinkle', label: 'Twinkle', params: { frequency: 0.08, variation: 1, coherence: 0, sync: 0, hardness: 0.8 } },
  { id: 'random-pick', label: 'Random Pick', params: { frequency: 0.25, variation: 0, coherence: 0, sync: 1, hardness: 1 } },
  {
    id: 'fire', label: 'Fire', params: { frequency: 0.5, variation: 1, coherence: 0.8, sync: 0, hardness: 0.1 },
    set: { drift: 0.6 }, arrow: { angle: UP, share: 0.3 },
  },
  { id: 'water', label: 'Water', params: { frequency: 0.5, variation: 1, coherence: 1, sync: 0, hardness: 0 } },
  { id: 'faulty', label: 'Faulty', params: { frequency: 0.95, variation: 0, coherence: 0, sync: 0, hardness: 1 } },
  { id: 'lightning', label: 'Lightning', params: { frequency: 0.04, variation: 0, coherence: 0, sync: 0, hardness: 0.9 } },
  {
    id: 'blobs', label: 'Blobs', params: { frequency: 0.5, variation: 0.4, coherence: 1, sync: 0, hardness: 0 },
    set: { drift: 0.35, rate: 2 }, arrow: { angle: 0.2, share: 0.45 },
  },
  {
    id: 'mosaic', label: 'Mosaic', params: { frequency: 0.5, variation: 0.6, coherence: 0, sync: 0, hardness: 0.6 },
    set: { rate: 2 }, unit: 'cells', cellShape: 'squares',
  },
];

/** Id of the preset the five params equal (tolerance 0.005), or null ("Custom"). */
export function matchNoisePreset(params: Record<string, number>): string | null {
  const hit = NOISE_PRESETS.find(p => NOISE_PARAM_KEYS.every(k => Math.abs((params[k] ?? 0) - p.params[k]) < 0.005));
  return hit?.id ?? null;
}

/**
 * Noise presets of the Texture tab (approved UX 3B: NOISE preset dropdown).
 * Values are the five shared params of the `plugins/noise` presets (the
 * native port's reference values). Color Jitter is left out: it only
 * varies color, which a texture does not do. A preset shows as "Custom"
 * as soon as one param deviates.
 */
/** Params a noise preset sets. */
export const NOISE_PARAM_KEYS = ['frequency', 'variation', 'coherence', 'sync', 'hardness'] as const;

export type NoiseParamKey = typeof NOISE_PARAM_KEYS[number];

/** One preset. */
export interface NoisePreset {
  id: string;
  label: string;
  params: Record<NoiseParamKey, number>;
}

export const NOISE_PRESETS: NoisePreset[] = [
  { id: 'candle', label: 'Candle', params: { frequency: 0.5, variation: 1, coherence: 0, sync: 0, hardness: 0.2 } },
  { id: 'twinkle', label: 'Twinkle', params: { frequency: 0.08, variation: 1, coherence: 0, sync: 0, hardness: 0.8 } },
  { id: 'random-pick', label: 'Random Pick', params: { frequency: 0.25, variation: 0, coherence: 0, sync: 1, hardness: 1 } },
  { id: 'fire', label: 'Fire', params: { frequency: 0.5, variation: 1, coherence: 0.8, sync: 0, hardness: 0.1 } },
  { id: 'water', label: 'Water', params: { frequency: 0.5, variation: 1, coherence: 1, sync: 0, hardness: 0 } },
  { id: 'faulty', label: 'Faulty', params: { frequency: 0.95, variation: 0, coherence: 0, sync: 0, hardness: 1 } },
  { id: 'lightning', label: 'Lightning', params: { frequency: 0.04, variation: 0, coherence: 0, sync: 0, hardness: 0.9 } },
];

/** Id of the preset the params equal (tolerance 0.005), or null ("Custom"). */
export function matchNoisePreset(params: Record<string, number>): string | null {
  const hit = NOISE_PRESETS.find(p => NOISE_PARAM_KEYS.every(k => Math.abs((params[k] ?? 0) - p.params[k]) < 0.005));
  return hit?.id ?? null;
}

/** Noise preset matching ("Custom" after a param change). */
import { describe, expect, it } from 'vitest';
import { TEXTURE_DEFAULT_PARAMS } from '~/utils/effects/defaults';
import { NOISE_PRESETS, matchNoisePreset } from './noise-presets';

describe('matchNoisePreset', () => {
  it('recognizes the default noise as Candle', () => {
    expect(matchNoisePreset(TEXTURE_DEFAULT_PARAMS.noise)).toBe('candle');
  });

  it('matches every preset and returns null after a change', () => {
    for (const p of NOISE_PRESETS) expect(matchNoisePreset({ ...p.params, rate: 8 })).toBe(p.id);
    expect(matchNoisePreset({ ...NOISE_PRESETS[0]!.params, hardness: 0.5 })).toBeNull();
  });
});

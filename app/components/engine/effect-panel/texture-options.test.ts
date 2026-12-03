// @vitest-environment node
/**
 * Texture tab helpers: strobe rate options per unit, anchor options and
 * "More opens by itself" (approved UX X-A / A-A).
 */
import { describe, expect, it } from 'vitest';
import { createTexture } from '~/utils/effects/defaults';
import { anchorOptions, moreDiffers, strobeRate, strobeRateLabel, strobeRateOptions, strobeRateUnit } from './texture-options';

describe('strobe rate', () => {
  it('offers beats in beat mode and Hz in time mode', () => {
    expect(strobeRateOptions('beat').map(o => o.label)).toEqual(['1/16', '1/8', '1/4', '1/2', '1']);
    expect(strobeRateOptions('time').map(o => o.value)).toContain(10);
    expect(strobeRateUnit('beat')).toBe('beat');
    expect(strobeRateUnit('time')).toBe('Hz');
  });

  it('falls back to the unit default and labels values', () => {
    const t = createTexture('strobe');
    expect(strobeRate(t, 'beat')).toBe(0.25);
    expect(strobeRate(t, 'time')).toBe(10);
    expect(strobeRateLabel(0.125, 'beat')).toBe('1/8');
    expect(strobeRateLabel(0.3, 'beat')).toBe('0.3');
  });
});

describe('anchorOptions', () => {
  it('hides "On the front" without motion unless it is the current value', () => {
    expect(anchorOptions(false, 'progress').map(a => a.value)).toEqual(['progress', 'space']);
    expect(anchorOptions(true, 'progress').map(a => a.value)).toEqual(['progress', 'front', 'space']);
    expect(anchorOptions(false, 'front').map(a => a.value)).toContain('front');
  });
});

describe('moreDiffers', () => {
  it('is false for defaults, true for a non-default anchor or rare param', () => {
    expect(moreDiffers(createTexture('noise'))).toBe(false);
    expect(moreDiffers(createTexture('sparkle'))).toBe(false);
    expect(moreDiffers(createTexture('noise', { anchor: 'space' }))).toBe(true);
    expect(moreDiffers(createTexture('strobe', { params: { flash: 0.3, scatter: 0.4 } }))).toBe(true);
    expect(moreDiffers(createTexture('noise', { params: { frequency: 0.9, variation: 1, coherence: 0, sync: 0, hardness: 0.2, rate: 8 } }))).toBe(false);
  });
});

// @vitest-environment node
/**
 * Texture presets of every kind (texture package 2026-12): each preset
 * matches itself after being applied, defaults match their kind's first
 * look, a changed matched value turns "Custom", old textures keep matching;
 * plus the option helpers of the Texture tab.
 */
import { describe, expect, it } from 'vitest';
import { TEXTURE_DEFAULT_PARAMS, createTexture } from '~/utils/effects/defaults';
import type { Texture, TextureKind } from '~/utils/effects/types';
import { NOISE_PRESETS } from './noise-presets';
import {
  CELL_SHAPE_OPTIONS, UNIT_OPTIONS, WAVE_OFFSET_OPTIONS, presetLabel, presetOptions, showsWaveAmount, showsWaveFlash,
} from './texture-feature-options';
import { matchTexturePreset, presetPatch, texturePresets } from './texture-presets';

const KINDS: TextureKind[] = ['noise', 'sparkle', 'strobe'];
/** A small rig (new grids and arrows sit on it). */
const POINTS = [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.6 }];

/** `t` with `patch` merged (keys set to undefined removed, like `patchTexture`). */
function apply(t: Texture, patch: Partial<Texture>): Texture {
  const next: Record<string, unknown> = { ...t, ...patch };
  for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
  return next as unknown as Texture;
}

/** Preset match with the kind's defaults. */
const match = (t: Texture) => matchTexturePreset(t, TEXTURE_DEFAULT_PARAMS[t.kind]);

describe('texture presets', () => {
  it('every preset matches itself after being applied to a fresh texture of its kind', () => {
    for (const kind of KINDS) {
      for (const p of texturePresets(kind)) {
        const t = createTexture(kind);
        expect(match(apply(t, presetPatch(t, p, POINTS, 'beat'))), `${kind}/${p.id}`).toBe(p.id);
      }
    }
  });

  it('the default noise is Candle and the default wave is Strobe', () => {
    expect(match(createTexture('noise'))).toBe('candle');
    expect(match(createTexture('strobe'))).toBe('strobe');
  });

  it('changing a matched value turns "Custom"', () => {
    const noise = createTexture('noise');
    expect(match({ ...noise, params: { ...noise.params, hardness: 0.7 } })).toBeNull();
    expect(match({ ...noise, unit: 'fixture' })).toBeNull();
    expect(match({ ...createTexture('strobe'), offset: 'alternate' })).toBeNull();
    expect(match({ ...createTexture('strobe'), params: { flash: 0.3, scatter: 0.4 } })).toBeNull();
  });

  it('an old Fire texture without drift or arrow still matches Fire', () => {
    const fire = NOISE_PRESETS.find(p => p.id === 'fire')!;
    expect(match(createTexture('noise', { params: { ...fire.params, rate: 8 } }))).toBe('fire');
  });

  it('a Cells preset creates a grid, a pixel preset drops the unit', () => {
    const t = createTexture('noise');
    const mosaic = apply(t, presetPatch(t, NOISE_PRESETS.find(p => p.id === 'mosaic')!, POINTS, 'beat'));
    expect(mosaic.unit).toBe('cells');
    expect(mosaic.cells?.shape).toBe('squares');
    const candle = apply(mosaic, presetPatch(mosaic, NOISE_PRESETS[0]!, POINTS, 'beat'));
    expect(candle.unit).toBeUndefined();
  });
});

describe('texture feature options', () => {
  it('lists the units, cell shapes and wave offsets in display order', () => {
    expect(UNIT_OPTIONS.map(o => o.value)).toEqual(['pixel', 'fixture', 'group', 'all', 'cells']);
    expect(UNIT_OPTIONS.every(o => o.icon && o.description)).toBe(true);
    expect(CELL_SHAPE_OPTIONS.map(o => o.value)).toEqual(['squares', 'voronoi', 'hex']);
    expect(WAVE_OFFSET_OPTIONS.map(o => o.value)).toEqual(['none', 'random', 'alternate', 'direction']);
  });

  it('labels presets, "Custom" for none', () => {
    expect(presetOptions('strobe')[0]).toEqual({ value: 'strobe', label: 'Strobe' });
    expect(presetLabel('noise', 'candle')).toBe('Candle');
    expect(presetLabel('sparkle', null)).toBe('Custom');
  });

  it('Flash only for a Hard wave, Amount only for a Random offset (old scatter = Random)', () => {
    const wave = createTexture('strobe');
    expect(showsWaveFlash(wave)).toBe(true);
    expect(showsWaveFlash({ ...wave, shape: 'pump' })).toBe(false);
    expect(showsWaveAmount(wave)).toBe(false);
    expect(showsWaveAmount({ ...wave, params: { flash: 0.3, scatter: 0.4 } })).toBe(true);
    expect(showsWaveAmount({ ...wave, offset: 'alternate', params: { flash: 0.3, scatter: 0.4 } })).toBe(false);
    expect(showsWaveFlash(createTexture('noise'))).toBe(false);
  });
});

/**
 * Preset color: manual color, RGB(W) rows, layer presets, layer variants
 * and `source` rows — the cases that used to fall back to gray and made
 * live pads / controller LEDs look gray.
 */
// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { Preset, PresetCategory } from './preset-types';
import { PRESET_FALLBACK_COLOR, findPresetColor, getPresetMainColor } from './preset-color';

/** Minimal preset. */
function preset(id: string, extra: Partial<Preset> = {}): Preset {
  return { id, name: id, createdAt: '', categories: [], ...extra } as Preset;
}

/** A color row with step-0 values per channel type. */
function colorRow(values: Record<string, number>, extra: Partial<PresetCategory> = {}): PresetCategory {
  return {
    type: 'color', label: 'wash', fixtureIds: [1],
    channels: Object.entries(values).map(([channelType, v], i) => ({ channelIndex: i, channelType, stepValues: [v] })),
    ...extra,
  } as PresetCategory;
}

/** A color steps layer with one step. */
function colorLayer(id: string, step: Record<string, number>, extra: Partial<Preset> = {}): Preset {
  return preset(id, {
    layer: 'steps',
    content: { layer: 'steps', parts: [{ category: 'color', values: { steps: [step], chaser: {} as never } }] },
    ...extra,
  });
}

describe('getPresetMainColor', () => {
  it('prefers the manual color', () => {
    expect(getPresetMainColor(preset('p', { color: '#123456', categories: [colorRow({ RED: 255 })] }))).toBe('#123456');
  });

  it('reads RGB rows and lifts white channels', () => {
    expect(getPresetMainColor(preset('p', { categories: [colorRow({ RED: 255, GREEN: 128, BLUE: 0 })] }))).toBe('#ff8000');
    expect(getPresetMainColor(preset('p', { categories: [colorRow({ WHITE: 200 })] }))).toBe('#c8c8c8');
  });

  it('reads a layer preset', () => {
    expect(getPresetMainColor(colorLayer('l', { RED: 0, GREEN: 0, BLUE: 255 }))).toBe('#0000ff');
  });

  it('resolves a layer variant against its base', () => {
    const base = colorLayer('base', { RED: 255, GREEN: 0, BLUE: 0 });
    const variant = preset('var', {
      layer: 'steps',
      basePresetId: 'base',
      contentPatch: { parts: [{ category: 'color', values: { steps: [{ RED: 0, GREEN: 255, BLUE: 0 }], chaser: {} } }] },
    });
    const all = [base, variant];
    expect(getPresetMainColor(variant, all)).toBe('#00ff00');
    // Without the project's presets the variant has nothing to read.
    expect(getPresetMainColor(variant)).toBe(PRESET_FALLBACK_COLOR);
  });

  it('follows a source row to its layer (and that layer\'s manual color)', () => {
    const layer = colorLayer('l', { RED: 255, GREEN: 0, BLUE: 255 });
    const p = preset('p', { categories: [{ type: 'color', label: 'wash', fixtureIds: [1], channels: [], source: 'l' }] });
    expect(getPresetMainColor(p, [layer, p])).toBe('#ff00ff');
    const colored = { ...layer, color: '#abcdef' };
    expect(getPresetMainColor(p, [colored, p])).toBe('#abcdef');
  });

  it('skips effect rows and survives source cycles', () => {
    const effectOnly = preset('e', { categories: [{ type: 'color', label: 'fx', fixtureIds: [1], channels: [], effect: {} as never }] });
    expect(findPresetColor(effectOnly)).toBeNull();
    const a = preset('a', { categories: [{ type: 'color', label: 'x', fixtureIds: [1], channels: [], source: 'b' }] });
    const b = preset('b', { categories: [{ type: 'color', label: 'x', fixtureIds: [1], channels: [], source: 'a' }] });
    expect(findPresetColor(a, [a, b])).toBeNull();
    expect(getPresetMainColor(a, [a, b])).toBe(PRESET_FALLBACK_COLOR);
  });
});

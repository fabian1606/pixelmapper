/**
 * Layer variant resolution: base edits propagate, missing base resolves to a
 * harmless empty layer, old single-category content is normalized, and the
 * resolver is memoized per presets array.
 */
import { describe, expect, it } from 'vitest';
import type { Preset } from '~/utils/engine/preset-types';
import { materializeLayer } from './materialize';
import { layerSlotsOf } from './slots';
import { chaser, fixture } from './test-helpers';
import type { LayerContent, LegacyLayerContent } from './types';
import { layerContentOf, resolvedPresetList, resolvedPresetMap, resolveLayerPreset } from './resolve';
import { buildLayerVariant, layerVariantsOf, writeLayerContent } from './variants';

/** One-step values content (RED = `red`, step length `beats`). */
function red(redValue: number, beats = 1): LayerContent {
  const { stepValues: _s, ...timing } = chaser([0], beats);
  return { layer: 'steps', parts: [{ category: 'color', values: { steps: [{ RED: redValue }], chaser: timing } }] };
}

/** Base layer. */
const base = (content: LayerContent): Preset => ({ id: 'B', name: 'Base', createdAt: '', categories: [], layer: 'steps', content });

/** Variant built against `presets`. */
function variantOf(presets: Preset[], content: LayerContent, id = 'V'): Preset {
  const v = buildLayerVariant({ base: presets[0]!, content, allPresets: presets, id, name: 'Fast', createdAt: '' });
  if (!v) throw new Error('no variant');
  return v;
}

describe('layer variants', () => {
  it('stores only a patch and resolves to the full content', () => {
    const presets = [base(red(255, 1))];
    const v = variantOf(presets, red(255, 0.5));
    expect(v.content).toBeUndefined();
    expect(v.basePresetId).toBe('B');
    expect(v.contentPatch).toEqual({ parts: { $key: 'category', $byId: { color: { values: { chaser: { stepDuration: { beatValue: 0.5 } } } } } } });
    const all = [...presets, v];
    expect(layerContentOf(v, all)).toEqual(red(255, 0.5));
    expect(layerVariantsOf('B', all)).toEqual([v]);
  });

  it('follows base edits (the base changes its value, the variant keeps its speed)', () => {
    const v = variantOf([base(red(255, 1))], red(255, 0.5));
    const edited = [base(red(40, 1)), v];
    expect(layerContentOf(v, edited)).toEqual(red(40, 0.5));
  });

  it('resolves a variant whose base is missing to a harmless empty layer', () => {
    const v = variantOf([base(red(255))], red(10));
    const orphan = resolveLayerPreset(v, [v]);
    expect(orphan.content).toBeUndefined();
    expect(layerSlotsOf(orphan)).toEqual([]);
    expect(materializeLayer(orphan, [fixture(1, 0, 0, ['RED'])], [1])).toEqual([]);
  });

  it('normalizes old single-category content to one part', () => {
    const { stepValues: _s, ...timing } = chaser([0]);
    const legacy: LegacyLayerContent = { layer: 'steps', category: 'dimmer', values: { steps: [{ DIMMER: 9 }], chaser: timing } };
    const old: Preset = { id: 'O', name: 'Old', createdAt: '', categories: [], layer: 'steps', content: legacy as unknown as LayerContent };
    const resolved = resolveLayerPreset(old, [old]);
    expect(resolved.content).toEqual({ layer: 'steps', parts: [{ category: 'dimmer', values: legacy.values }] });
    expect(layerSlotsOf(resolved)).toEqual([{ layer: 'steps', category: 'dimmer' }]);
  });

  it('is memoized per presets array and returns the input list without variants', () => {
    const plain = [base(red(1))];
    expect(resolvedPresetList(plain)).toBe(plain);
    expect(resolvedPresetMap(plain).get('B')).toBe(plain[0]);
    const all = [plain[0]!, variantOf(plain, red(2))];
    const first = resolvedPresetMap(all).get('V');
    expect(resolvedPresetMap(all).get('V')).toBe(first);
    expect(resolveLayerPreset(all[1]!, all)).toBe(first);
  });

  it('writes new content as a new patch on a variant and as content on a base', () => {
    const presets = [base(red(255, 1))];
    const v = variantOf(presets, red(255, 0.5));
    const all = [...presets, v];
    const written = writeLayerContent(v, red(255, 0.25), all);
    expect(written.content).toBeUndefined();
    expect(layerContentOf(written, [presets[0]!, written])).toEqual(red(255, 0.25));
    const b = writeLayerContent(presets[0]!, red(7), all);
    expect(b.content).toEqual(red(7));
    // A variant whose base is gone keeps its full content instead.
    expect(writeLayerContent(v, red(3), [v]).content).toEqual(red(3));
  });
});

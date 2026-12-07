/**
 * Section sources and layer presets: the 'layers' source lists "Preset" plus
 * the layers of one slot; "all presets" / variants never list layers; a
 * curated list may hold layers.
 */
import { describe, expect, it } from 'vitest';
import type { Preset } from '~/utils/engine/preset-types';
import { resolveSectionSource } from './sections';

/** Minimal layer preset of a slot (content is only read for its part's category). */
function layer(id: string, kind: 'steps' | 'motion', category: 'color' | 'dimmer'): Preset {
  return {
    id, name: id, createdAt: '', categories: [], layer: kind,
    content: { layer: kind, parts: [{ category }] } as unknown as Preset['content'],
  };
}

const presets: Preset[] = [
  { id: 'warm', name: 'Warm', createdAt: '', categories: [] },
  { id: 'warm-v', name: 'Warm 2', createdAt: '', categories: [], basePresetId: 'warm' },
  layer('red', 'steps', 'color'),
  layer('blue', 'steps', 'color'),
  layer('fade', 'steps', 'dimmer'),
  layer('sweep', 'motion', 'color'),
];

describe('layers section source', () => {
  it('lists "Preset" first, then the layers of the slot in list order', () => {
    const slots = resolveSectionSource('layers', {
      savedPresets: presets, selectedPresetId: 'warm', layerSlot: { layer: 'steps', category: 'color' },
    });
    expect(slots.map(s => s.label ?? s.preset.id)).toEqual(['Preset', 'red', 'blue']);
    expect(slots[0]!.clearsLayerSlot).toEqual({ layer: 'steps', category: 'color' });
    // The "Preset" slot shows the active preset (its color).
    expect(slots[0]!.preset.id).toBe('warm');
    expect(slots[1]!.clearsLayerSlot).toBeUndefined();
  });

  it('keeps a "Preset" slot without an active preset', () => {
    const slots = resolveSectionSource('layers', {
      savedPresets: presets, selectedPresetId: null, layerSlot: { layer: 'motion', category: 'color' },
    });
    expect(slots.map(s => s.label ?? s.preset.id)).toEqual(['Preset', 'sweep']);
    expect(slots[0]!.preset.name).toBe('Preset');
  });

  it('lists every values layer when the section has no slot yet (default: all categories)', () => {
    const slots = resolveSectionSource('layers', { savedPresets: presets, selectedPresetId: null });
    expect(slots.slice(1).map(s => s.preset.id)).toEqual(['red', 'blue', 'fade']);
    expect(slots[0]!.clearsLayerSlot).toEqual({ layer: 'steps', category: 'all' });
  });

  it('"all" lists every layer of the kind, whatever its categories', () => {
    const slots = resolveSectionSource('layers', {
      savedPresets: presets, selectedPresetId: null, layerSlot: { layer: 'motion', category: 'all' },
    });
    expect(slots.slice(1).map(s => s.preset.id)).toEqual(['sweep']);
  });

  it('keeps layers out of "all presets" and the variants', () => {
    const all = resolveSectionSource('all-presets', { savedPresets: presets, selectedPresetId: null });
    expect(all.map(s => s.preset.id)).toEqual(['warm']);
    const variants = resolveSectionSource('preset-variants', { savedPresets: presets, selectedPresetId: 'warm' });
    expect(variants.map(s => s.preset.id)).toEqual(['warm', 'warm-v']);
  });

  it('lets a curated list hold layers', () => {
    const picked = resolveSectionSource('selected-presets', {
      savedPresets: presets, selectedPresetId: null, selectedPresetIds: ['red', 'warm'],
    });
    expect(picked.map(s => s.preset.id)).toEqual(['red', 'warm']);
  });
});

describe('layer-variants section source', () => {
  /** Variant of a layer (resolved through its base; an empty patch keeps the base's parts). */
  const variant = (id: string, base: string): Preset => ({
    id, name: id, createdAt: '', categories: [], layer: 'steps', basePresetId: base, contentPatch: {} as Preset['contentPatch'],
  });
  const withVariants: Preset[] = [...presets, variant('red-2', 'red'), variant('blue-2', 'blue')];
  const slot = { layer: 'steps', category: 'color' } as const;
  const ids = (active: string[]) => resolveSectionSource('layer-variants', {
    savedPresets: withVariants, selectedPresetId: null, layerSlot: slot, activeLayerIds: new Set(active),
  }).map(s => s.preset.id);

  it('is empty while no layer is active', () => {
    expect(ids([])).toEqual([]);
  });

  it('lists the active layer followed by its variants', () => {
    expect(ids(['red'])).toEqual(['red', 'red-2']);
  });

  it('keeps the base listed while a variant is active', () => {
    expect(ids(['blue-2'])).toEqual(['blue', 'blue-2']);
  });

  it('ignores active layers of another slot', () => {
    expect(ids(['fade', 'sweep'])).toEqual([]);
  });
});

describe('layers section with picked layers', () => {
  it('lists "Preset" and only the picked layers, in their order', () => {
    const slots = resolveSectionSource('layers', {
      savedPresets: presets, selectedPresetId: 'warm', layerSlot: { layer: 'steps', category: 'color' },
      pick: 'choose', selectedLayerIds: ['blue', 'gone', 'warm', 'red'], presetOrder: ['red'], hiddenPresetIds: [],
    });
    expect(slots[0]!.clearsLayerSlot).toBeTruthy();
    expect(slots.slice(1).map(s => s.preset.id)).toEqual(['blue', 'red']);
  });
});

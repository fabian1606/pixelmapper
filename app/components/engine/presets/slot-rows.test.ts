/**
 * Pure helpers of the expanded-preset slots: the slot of a row, the layers
 * the slot menu offers (variants after their base), the usage text
 * of a layer entry and the delete confirmation text.
 */
import { describe, expect, it } from 'vitest';
import type { Preset } from '~/utils/engine/preset-types';
import type { LayerContent } from '~/utils/layers/types';
import { createEffect } from '~/utils/effects/defaults';
import { deleteLayerMessage, slotLayerChoices, slotOfRow, usageText, usedInText } from './slot-rows';

/** Layer preset of `layer` + `category` (optionally a variant of `base`). */
function layer(id: string, kind: 'steps' | 'motion', category: 'color' | 'dimmer', base?: string): Preset {
  const content: LayerContent = kind === 'steps'
    ? { layer: 'steps', parts: [{ category, values: { steps: [{ RED: 255 }], chaser: {} as never } }] }
    : { layer: 'motion', parts: [{ category, effect: createEffect('intensity', 'motion', []) }] };
  return { id, name: id, createdAt: '', categories: [], layer: kind, content, ...(base ? { basePresetId: base } : {}) };
}

describe('slotOfRow', () => {
  it('uses the row layer, else the effect layer, else values', () => {
    expect(slotOfRow({ type: 'color', label: '', fixtureIds: [], channels: [] })).toEqual({ layer: 'steps', category: 'color' });
    expect(slotOfRow({ type: 'dimmer', label: '', fixtureIds: [], channels: [], source: 'x', layer: 'motion' })).toEqual({ layer: 'motion', category: 'dimmer' });
    const effect = createEffect('intensity', 'texture', []);
    expect(slotOfRow({ type: 'dimmer', label: '', fixtureIds: [], channels: [], effect })).toEqual({ layer: 'texture', category: 'dimmer' });
  });
});

describe('slotLayerChoices', () => {
  const presets: Preset[] = [
    layer('sweep', 'motion', 'dimmer'),
    layer('red', 'steps', 'color'),
    layer('circle', 'motion', 'dimmer'),
    layer('sweep-fast', 'motion', 'dimmer', 'sweep'),
    layer('dim', 'steps', 'dimmer'),
    { id: 'look', name: 'Look', createdAt: '', categories: [] },
  ];

  it('lists a layer with a part for the slot among others', () => {
    const multi: Preset = {
      id: 'multi', name: 'multi', createdAt: '', categories: [], layer: 'motion',
      content: { layer: 'motion', parts: [{ category: 'color', effect: createEffect('color', 'motion', []) }, { category: 'dimmer', effect: createEffect('intensity', 'motion', []) }] },
    };
    expect(slotLayerChoices([multi], { layer: 'motion', category: 'dimmer' }).map(p => p.id)).toEqual(['multi']);
    expect(slotLayerChoices([multi], { layer: 'motion', category: 'beam' })).toEqual([]);
  });

  it('lists only layers of the same kind and category, variants right after their base', () => {
    const out = slotLayerChoices(presets, { layer: 'motion', category: 'dimmer' });
    expect(out.map(p => p.id)).toEqual(['sweep', 'sweep-fast', 'circle']);
  });

  it('does not offer a variant that resolved to no content (base gone)', () => {
    const orphan: Preset = { id: 'o', name: 'o', createdAt: '', categories: [], layer: 'motion', basePresetId: 'gone' };
    expect(slotLayerChoices([...presets, orphan], { layer: 'motion', category: 'dimmer' }).map(p => p.id)).not.toContain('o');
  });
});

describe('usage text', () => {
  it('says nothing / singular / plural', () => {
    expect(usageText(0)).toBe('');
    expect(usageText(1)).toBe('1 preset');
    expect(usageText(3)).toBe('3 presets');
  });

  it('phrases the change bar count', () => {
    expect(usedInText(0)).toBe('not used in any preset');
    expect(usedInText(1)).toBe('used in 1 preset');
    expect(usedInText(4)).toBe('used in 4 presets');
  });

  it('names the count in the delete confirmation', () => {
    expect(deleteLayerMessage('Sweep', 1)).toContain('1 preset uses "Sweep"');
    expect(deleteLayerMessage('Sweep', 3)).toContain('3 presets use "Sweep"');
    expect(deleteLayerMessage('Sweep', 3)).toContain('copied into them');
  });
});

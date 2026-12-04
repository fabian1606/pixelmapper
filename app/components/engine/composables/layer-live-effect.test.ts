/**
 * Live effect of an active layer (`layer-live-effect.ts`): ids per part as
 * `materializeLayer` derives them, values parts without an effect, and the
 * store wrapper picking a part by category.
 */
import { describe, expect, it, vi } from 'vitest';
import { createEffect, createMotionSegment } from '~/utils/effects/defaults';
import type { Preset } from '~/utils/engine/preset-types';
import type { LayerAssignment } from '~/utils/layers/types';
import { fixture, layerPreset } from '~/utils/layers/test-helpers';
import { materializeLayer } from '~/utils/layers/materialize';
import { chaser } from '~/utils/layers/test-helpers';

const store = { savedPresets: [] as Preset[], activeLayers: [] as LayerAssignment[], flatFixtures: [] as ReturnType<typeof fixture>[] };
vi.mock('~/stores/engine-store', () => ({ useEngineStore: () => store }));
const { activeLayerLiveEffect, layerLiveEffects, liveElementId } = await import('./layer-live-effect');

/** Motion layer on color and dimmer. */
function motion(): Preset {
  const a = createEffect('color', 'motion', [], 'a');
  a.motion.items = [createMotionSegment('travel', { id: 's1' })];
  const b = createEffect('intensity', 'motion', [], 'b');
  b.motion.items = [createMotionSegment('expand', { id: 's2' })];
  return layerPreset('M', { layer: 'motion', parts: [{ category: 'color', effect: a }, { category: 'dimmer', effect: b }] });
}

const fixtures = [fixture(1, 0, 0, ['RED', 'DIMMER']), fixture(2, 1, 0, ['DIMMER'])];

describe('layerLiveEffects', () => {
  it('matches the materialized effect and element ids per part', () => {
    const layer = motion();
    const lives = layerLiveEffects(layer, [1, 2], fixtures);
    const rows = materializeLayer(layer, fixtures, [1, 2]);
    expect(lives.map(l => [l.slot.category, l.category, l.fixtureIds, l.effectId])).toEqual([
      ['color', 'color', [1], rows[0]!.effect!.id],
      ['dimmer', 'intensity', [1, 2], rows[1]!.effect!.id],
    ]);
    expect(liveElementId(lives[1]!, 's2')).toBe(rows[1]!.effect!.motion.items[0]!.id);
  });

  it('a values part without gradients has no effect id and opens the row type\'s tab', () => {
    const { stepValues: _s, ...timing } = chaser([0]);
    const layer = layerPreset('V', { layer: 'steps', parts: [{ category: 'dimmer', values: { steps: [{ DIMMER: 1 }], chaser: timing } }] });
    expect(layerLiveEffects(layer, [2], fixtures)).toEqual([
      { presetId: 'V', slot: { layer: 'steps', category: 'dimmer' }, category: 'intensity', fixtureIds: [2], effectId: null },
    ]);
  });
});

describe('activeLayerLiveEffect', () => {
  it('reads the assignment from the store and picks the part by category', () => {
    store.savedPresets = [motion()];
    store.flatFixtures = fixtures;
    store.activeLayers = [{ presetId: 'M', fixtureIds: [1, 2] }];
    expect(activeLayerLiveEffect('M')!.slot.category).toBe('color');
    expect(activeLayerLiveEffect('M', 'dimmer')!.fixtureIds).toEqual([1, 2]);
    store.activeLayers = [];
    expect(activeLayerLiveEffect('M')).toBeNull();
  });
});

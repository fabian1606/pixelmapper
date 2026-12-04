/**
 * Layer slots, assignments (L5) and the target rule (L4).
 */
import { describe, expect, it } from 'vitest';
import { createEffect } from '~/utils/effects/defaults';
import type { Preset } from '~/utils/engine/preset-types';
import { assignLayer, fillsSlot, isLayerPreset, layerSlotsOf, resolveLayerTarget, unassignLayer } from './slots';
import { fixture, layerPreset, plainPreset } from './test-helpers';
import type { LayerAssignment, LegacyLayerContent } from './types';

/** Values layer of a category. */
const values = (category: 'color' | 'dimmer'): LegacyLayerContent => ({
  layer: 'steps',
  category,
  values: { steps: [{ RED: 255 }], chaser: { stepsCount: 1, activeEditStep: 0, isPlaying: false, stepDuration: { mode: 'beat', timeMs: 1000, beatValue: 1, beatOffset: 0 }, fadeDuration: { mode: 'beat', timeMs: 0, beatValue: 0, beatOffset: 0 } } },
});
/** Motion layer on color. */
const motion = (): LegacyLayerContent => ({ layer: 'motion', category: 'color', effect: createEffect('color', 'motion', [], 'e') });

const red = layerPreset('red', values('color'));
const blue = layerPreset('blue', values('color'));
const dim = layerPreset('dim', values('dimmer'));
const travel = layerPreset('travel', motion());
/** Values layer with a color and a dimmer part. */
const scene: Preset = {
  id: 'scene', name: 'scene', createdAt: '', categories: [], layer: 'steps',
  content: { layer: 'steps', parts: [
    { category: 'color', values: (values('color') as unknown as { values: never }).values },
    { category: 'dimmer', values: (values('dimmer') as unknown as { values: never }).values },
  ] },
};
const all: Preset[] = [red, blue, dim, travel, scene];

describe('slots', () => {
  it('recognises layer presets and their slots', () => {
    expect(isLayerPreset(red)).toBe(true);
    expect(isLayerPreset(plainPreset('p', []))).toBe(false);
    expect(layerSlotsOf(red)).toEqual([{ layer: 'steps', category: 'color' }]);
    expect(layerSlotsOf(travel)).toEqual([{ layer: 'motion', category: 'color' }]);
    expect(layerSlotsOf(plainPreset('p', []))).toEqual([]);
    expect(layerSlotsOf(scene)).toEqual([{ layer: 'steps', category: 'color' }, { layer: 'steps', category: 'dimmer' }]);
    expect(fillsSlot(scene, { layer: 'steps', category: 'dimmer' })).toBe(true);
    expect(fillsSlot(scene, { layer: 'motion', category: 'dimmer' })).toBe(false);
  });
});

describe('assignLayer', () => {
  it('takes the fixtures out of older assignments of the same slot only', () => {
    const start: LayerAssignment[] = [
      { presetId: 'red', fixtureIds: [1, 2, 3] },
      { presetId: 'travel', fixtureIds: [1, 2] },
      { presetId: 'dim', fixtureIds: [2] },
    ];
    const next = assignLayer(start, blue, [2, 3], all);
    expect(next).toEqual([
      { presetId: 'red', fixtureIds: [1] },
      { presetId: 'travel', fixtureIds: [1, 2] },
      { presetId: 'dim', fixtureIds: [2] },
      { presetId: 'blue', fixtureIds: [2, 3] },
    ]);
    // Untouched assignments keep their identity; the input is not mutated.
    expect(next[1]).toBe(start[1]);
    expect(start[0]!.fixtureIds).toEqual([1, 2, 3]);
  });

  it('drops emptied assignments and merges into its own one', () => {
    const start: LayerAssignment[] = [{ presetId: 'blue', fixtureIds: [1] }, { presetId: 'red', fixtureIds: [2] }];
    expect(assignLayer(start, red, [1, 3, 3], all)).toEqual([{ presetId: 'red', fixtureIds: [2, 1, 3] }]);
  });

  it('per slot: a layer filling all slots of an older one takes its fixtures; a partial overlap keeps them and comes later', () => {
    // `scene` fills color + dimmer: it takes fixture 2 from `red` and `dim` entirely.
    expect(assignLayer([{ presetId: 'red', fixtureIds: [1, 2] }, { presetId: 'dim', fixtureIds: [2] }], scene, [2], all)).toEqual([
      { presetId: 'red', fixtureIds: [1] },
      { presetId: 'scene', fixtureIds: [2] },
    ]);
    // `red` fills only color of `scene`: scene keeps fixture 2 (it still supplies dimmer), red comes after it.
    const start: LayerAssignment[] = [{ presetId: 'scene', fixtureIds: [1, 2] }];
    expect(assignLayer(start, red, [2], all)).toEqual([
      { presetId: 'scene', fixtureIds: [1, 2] },
      { presetId: 'red', fixtureIds: [2] },
    ]);
    // An own assignment placed before the partial one moves the fixtures to a new entry at the end.
    const before: LayerAssignment[] = [{ presetId: 'red', fixtureIds: [1] }, { presetId: 'scene', fixtureIds: [1, 2] }];
    expect(assignLayer(before, red, [1, 2], all)).toEqual([
      { presetId: 'scene', fixtureIds: [1, 2] },
      { presetId: 'red', fixtureIds: [1, 2] },
    ]);
  });

  it('treats number and string ids alike', () => {
    expect(assignLayer([{ presetId: 'red', fixtureIds: ['1', 2] }], blue, [1], all))
      .toEqual([{ presetId: 'red', fixtureIds: [2] }, { presetId: 'blue', fixtureIds: [1] }]);
  });

  it('ignores ordinary presets', () => {
    const start: LayerAssignment[] = [{ presetId: 'red', fixtureIds: [1] }];
    expect(assignLayer(start, plainPreset('p', []), [1], all)).toEqual(start);
  });
});

describe('unassignLayer', () => {
  const start: LayerAssignment[] = [{ presetId: 'red', fixtureIds: [1, 2] }, { presetId: 'dim', fixtureIds: [1] }];

  it('removes the whole layer without fixture ids', () => {
    expect(unassignLayer(start, 'red')).toEqual([{ presetId: 'dim', fixtureIds: [1] }]);
  });

  it('removes only the given fixtures and drops empty assignments', () => {
    expect(unassignLayer(start, 'red', [2])).toEqual([{ presetId: 'red', fixtureIds: [1] }, start[1]]);
    expect(unassignLayer(start, 'dim', [1])).toEqual([start[0]]);
  });
});

describe('resolveLayerTarget', () => {
  const fixtures = [
    fixture(1, 0, 0, ['RED', 'GREEN']),
    fixture(2, 1, 0, ['RED']),
    fixture(3, 2, 0, ['DIMMER']),
  ];

  it('uses the selection, filtered to the category', () => {
    expect(resolveLayerTarget({ layer: red, selectedIds: new Set([3, 2]), activePreset: null, fixtures })).toEqual([2]);
  });

  it('a selection without the category falls through to the active preset, then to all', () => {
    expect(resolveLayerTarget({ layer: red, selectedIds: new Set([3]), activePreset: plainPreset('p', [1]), fixtures })).toEqual([1]);
    expect(resolveLayerTarget({ layer: red, selectedIds: new Set([3]), activePreset: null, fixtures })).toEqual([1, 2]);
  });

  it('falls back to the active preset, then to every fixture with the category', () => {
    expect(resolveLayerTarget({ layer: red, selectedIds: new Set(), activePreset: plainPreset('p', [2, 3]), fixtures })).toEqual([2]);
    expect(resolveLayerTarget({ layer: red, selectedIds: new Set(), activePreset: plainPreset('p', [3]), fixtures })).toEqual([1, 2]);
    expect(resolveLayerTarget({ layer: dim, selectedIds: new Set(), activePreset: null, fixtures })).toEqual([3]);
  });

  it('a multi-category layer targets fixtures with any of its categories', () => {
    expect(resolveLayerTarget({ layer: scene, selectedIds: new Set(), activePreset: null, fixtures })).toEqual([1, 2, 3]);
  });

  it('matches string selection ids against number fixture ids', () => {
    expect(resolveLayerTarget({ layer: red, selectedIds: new Set(['1']), activePreset: null, fixtures })).toEqual([1]);
  });
});

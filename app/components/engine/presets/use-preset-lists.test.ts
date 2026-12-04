/**
 * Lists of the presets panel: Presets side without layers, Layers side per
 * kind (base layers, variants nested under them), the active state from `activeLayers`, the
 * layer icons of a preset and the colour swatch of a values layer.
 */
import { describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import type { Preset } from '~/utils/engine/preset-types';
import type { LayerAssignment } from '~/utils/layers/types';
import { createEffect, createMotionSegment } from '~/utils/effects/defaults';

// E's active state: a layer with an assignment on any fixture supplies a slot here.
vi.mock('~/components/engine/composables/layer-slot-state', () => ({
  suppliedLayerIds: (assignments: LayerAssignment[]) => new Set(assignments.filter(a => a.fixtureIds.length > 0).map(a => a.presetId)),
}));

const { usePresetLists } = await import('./use-preset-lists');
const { layerSwatchBackground } = await import('./layer-swatch');

/** Motion effect with one segment. */
function motion() {
  const e = createEffect('intensity', 'motion', []);
  e.motion.items = [createMotionSegment('travel')];
  return e;
}

/** Ordinary preset with a values row and a motion row. */
const look: Preset = {
  id: 'look', name: 'Opener', createdAt: '',
  categories: [
    { type: 'color', label: 'c', fixtureIds: [1], channels: [{ channelIndex: 0, channelType: 'RED', stepValues: [255] }] },
    { type: 'dimmer', label: 'fx', fixtureIds: [1], channels: [], effect: motion() },
  ],
};
const lookVariant: Preset = { id: 'look-v', name: 'V', createdAt: '', basePresetId: 'look', categories: [] };
const red: Preset = {
  id: 'red', name: 'Red', createdAt: '', categories: [], layer: 'steps',
  content: { layer: 'steps', parts: [{ category: 'color', values: { steps: [{ RED: 255, GREEN: 0, BLUE: 0 }], chaser: {} as never } }] },
};
/** Variant of `red` whose patch replaces its parts with a blue step. */
const redVariant: Preset = {
  id: 'red-v', name: 'Red 2', createdAt: '', categories: [], layer: 'steps', basePresetId: 'red',
  contentPatch: { parts: [{ category: 'color', values: { steps: [{ RED: 0, GREEN: 0, BLUE: 255 }], chaser: {} } }] },
};
/** A layer variant whose base is gone (hidden like an orphaned preset variant). */
const orphan: Preset = { ...redVariant, id: 'orphan', basePresetId: 'gone' };
const sweep: Preset = {
  id: 'sweep', name: 'Sweep', createdAt: '', categories: [], layer: 'motion',
  content: { layer: 'motion', parts: [{ category: 'dimmer', effect: motion() }] },
};

/** Lists over the sample presets. */
function setup(active: LayerAssignment[] = []) {
  const savedPresets = ref<Preset[]>([look, lookVariant, red, redVariant, sweep, orphan]);
  const activeLayers = ref<LayerAssignment[]>(active);
  const lists = usePresetLists({ savedPresets, selectedPresetId: ref('look-v'), activeLayers });
  return { lists, activeLayers };
}

describe('usePresetLists', () => {
  it('shows only presets without layer on the Presets side', () => {
    const { lists } = setup();
    expect(lists.basePresets.value.map(p => p.id)).toEqual(['look']);
    expect(lists.getVariants('look').map(p => p.id)).toEqual(['look-v']);
    expect(lists.presetCount.value).toBe(2);
  });

  it('lists base layers per section with their variants nested; orphans are hidden', () => {
    const { lists } = setup();
    expect(lists.layerSections.value.steps.map(p => p.id)).toEqual(['red']);
    expect(lists.layerSections.value.motion.map(p => p.id)).toEqual(['sweep']);
    expect(lists.layerSections.value.texture).toEqual([]);
    expect(lists.getVariants('red')).toEqual([]);
    expect(lists.getLayerVariants('red').map(p => p.id)).toEqual(['red-v']);
    expect(lists.layerCounts.value).toEqual({ steps: 3, motion: 1, texture: 0 });
    expect(lists.layerCount.value).toBe(4);
  });

  it('resolves layer variants for lookups', () => {
    const { lists } = setup();
    const v = lists.presetById.value.get('red-v')!;
    expect(v.content).toMatchObject({ layer: 'steps', parts: [{ category: 'color', values: { steps: [{ BLUE: 255 }] } }] });
    expect(lists.presetById.value.get('orphan')!.content).toBeUndefined();
    expect(lists.resolvedPresets.value.find(p => p.id === 'red-v')!.content).toBeDefined();
  });

  it('marks layers active while they are in activeLayers', () => {
    const { lists, activeLayers } = setup();
    expect(lists.hasActiveLayers.value).toBe(false);
    activeLayers.value = [{ presetId: 'sweep', fixtureIds: [1] }];
    expect(lists.activeLayerIds.value.has('sweep')).toBe(true);
    expect(lists.activeLayerIds.value.has('red')).toBe(false);
    expect(lists.hasActiveLayers.value).toBe(true);
  });

  it('reports the active base', () => {
    const { lists } = setup();
    expect(lists.activeBaseId.value).toBe('look');
  });
});

describe('layerSwatchBackground', () => {
  it('fills one colour per step of the colour part; several steps give a split swatch', () => {
    expect(layerSwatchBackground(red.content)).toBe('#ff0000');
    const two = {
      layer: 'steps',
      parts: [
        { category: 'dimmer', values: { steps: [{ DIMMER: 255 }], chaser: {} } },
        { category: 'color', values: { steps: [{ RED: 255 }, { BLUE: 255 }], chaser: {} } },
      ],
    } as unknown as Preset['content'];
    expect(layerSwatchBackground(two)).toBe('linear-gradient(90deg, #ff0000 0% 50%, #0000ff 50% 100%)');
  });

  it('is null without a colour part (the category / layer icon shows instead)', () => {
    expect(layerSwatchBackground(sweep.content)).toBeNull();
    const dimmer = { layer: 'steps', parts: [{ category: 'dimmer', values: { steps: [{ DIMMER: 255 }], chaser: {} } }] } as unknown as Preset['content'];
    expect(layerSwatchBackground(dimmer)).toBeNull();
  });
});

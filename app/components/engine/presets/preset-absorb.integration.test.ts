/**
 * Saving a running preset that has a layer on top links the layer (real
 * `extractCategories`, `abstractLayer`, `linkUnchangedLayerSlots`,
 * `resolveActive`, `presetDiffersByLayers`, `assignmentsAfterSave`, preset
 * commands; only the stores and the activation are mocked):
 * - nothing edited, layer assigned → the preset can be overwritten;
 * - the overwrite stores a `source` row, the assignment ends, the output is
 *   the same; undo restores the preset rows and the assignment;
 * - a variant (overwrite or "Create Variant") stores the link as its
 *   difference.
 */
import { describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import type { Command } from '~/components/engine/composables/use-history';
import type { Preset } from '~/utils/engine/preset-types';
import type { LayerAssignment } from '~/utils/layers/types';
import { fixture } from '~/utils/layers/test-helpers';

vi.mock('~/composables/live-ops/color-override-ops', () => ({ forgetColorOverride: () => {} }));
vi.mock('~/stores/engine-store', () => ({ useEngineStore: () => { throw new Error('no store in tests'); } }));
vi.mock('~/stores/live-bus-store', () => ({ useLiveBusStore: () => { throw new Error('no store in tests'); } }));
vi.mock('~/components/engine/composables/use-history', () => ({ persistChange: () => {} }));
vi.mock('~/components/engine/composables/preset-activation', () => ({ toggleActivePreset: vi.fn() }));

const { extractCategories } = await import('~/components/engine/composables/preset-diff');
const { NO_LAYERS, resolveActive } = await import('~/components/engine/composables/preset-stack');
const { presetDiffersByLayers } = await import('~/components/engine/composables/preset-absorb-layers');
const { abstractLayer } = await import('~/utils/layers/abstract');
const { usePresetActions } = await import('./use-preset-actions');

/** Four RGB + dimmer fixtures; `dimmer` is what the layer puts on DIMMER. */
function rig(dimmer: number) {
  return Array.from({ length: 4 }, (_, i) => fixture(`f${i}`, i, 0, [
    { type: 'DIMMER', values: [dimmer] },
    { type: 'RED', values: [255] },
    'GREEN',
    'BLUE',
  ]));
}

/** The stored look (RED only), the dimmer layer from the running state, and the live fixtures. */
function scene() {
  const look: Preset = { id: 'look', name: 'Look', createdAt: '', categories: extractCategories(rig(0), [], null) };
  const live = rig(128);
  const dimRows = extractCategories(live, [], null).filter(r => r.type === 'dimmer');
  const result = abstractLayer({ layer: 'steps', category: 'dimmer', rows: dimRows, fixtures: live });
  if (!result.ok) throw new Error('layer not abstractable');
  const dim: Preset = { id: 'dim', name: 'Dim', createdAt: '', categories: [], layer: 'steps', content: result.content };
  const all = live.map(f => f.id);
  return { look, dim, live, all };
}

/** Actions over `presets` with `active` selected and the dimmer layer assigned on all fixtures. */
function setup(presets: Preset[], active: string, live: ReturnType<typeof rig>, all: (string | number)[]) {
  const savedPresets = ref<Preset[]>(presets);
  const layers = ref<readonly LayerAssignment[]>([{ presetId: 'dim', fixtureIds: [...all] }]);
  const selectedPresetId = ref<string | null>(active);
  const executed: Command[] = [];
  const actions = usePresetActions({
    fixtures: () => live,
    nodes: () => undefined,
    effects: () => [],
    activeLayers: () => layers.value,
    savedPresets,
    selectedPresetId,
    history: { execute: (c: Command) => { c.execute(); executed.push(c); } },
    rename: { startRename: vi.fn() } as never,
    hasUnsaved: () => true,
    getVariants: id => savedPresets.value.filter(p => p.basePresetId === id),
    openPreset: ref(undefined),
    setActiveLayers: (next) => { layers.value = next; },
  });
  /** Unsaved changes of the live state against the composite. */
  const unsaved = () => {
    const id = selectedPresetId.value;
    const preset = savedPresets.value.find(p => p.id === id) ?? null;
    return extractCategories(live, [], resolveActive(preset, layers.value, savedPresets.value, live));
  };
  return { actions, savedPresets, layers, selectedPresetId, executed, unsaved };
}

describe('saving a preset with a layer on top', () => {
  it('overwrite links the layer, ends its assignment, keeps the output; undo restores both', () => {
    const { look, dim, live, all } = scene();
    const { actions, savedPresets, layers, executed, unsaved } = setup([look, dim], 'look', live, all);
    // Nothing edited, yet the look differs from the stored preset.
    expect(unsaved()).toEqual([]);
    expect(presetDiffersByLayers(look, layers.value, savedPresets.value)).toBe(true);

    actions.handleOverwrite(look);
    const saved = savedPresets.value.find(p => p.id === 'look')!;
    expect(saved.categories.find(r => r.source === 'dim')).toMatchObject({ type: 'dimmer', layer: 'steps' });
    expect(layers.value).toEqual([]);
    expect(unsaved()).toEqual([]);
    expect(presetDiffersByLayers(saved, layers.value, savedPresets.value)).toBe(false);
    // Same output: the composite without the layer resolves to the same programmed state.
    expect(extractCategories(live, [], resolveActive(saved, NO_LAYERS, savedPresets.value, live))).toEqual([]);

    executed[0]!.undo();
    expect(savedPresets.value.find(p => p.id === 'look')!.categories).toEqual(look.categories);
    expect(layers.value).toEqual([{ presetId: 'dim', fixtureIds: all }]);
  });

  it('overwriting an active variant stores the link as its difference', () => {
    const { look, dim, live, all } = scene();
    const variant: Preset = { id: 'v', name: 'V', createdAt: '', basePresetId: 'look', categories: [] };
    const { actions, savedPresets, layers, unsaved } = setup([look, variant, dim], 'v', live, all);
    expect(unsaved()).toEqual([]);

    actions.handleOverwrite(variant);
    const saved = savedPresets.value.find(p => p.id === 'v')!;
    // The colour equals the base: only the link is the variant's difference.
    expect(saved.categories).toHaveLength(1);
    expect(saved.categories[0]).toMatchObject({ source: 'dim', type: 'dimmer', layer: 'steps' });
    expect(layers.value).toEqual([]);
    expect(unsaved()).toEqual([]);
  });

  it('"Create Variant" saves the link as the new variant and ends the assignment', () => {
    const { look, dim, live, all } = scene();
    const { actions, savedPresets, layers, selectedPresetId, executed } = setup([look, dim], 'look', live, all);

    actions.quickSaveVariant(look);
    const variant = savedPresets.value.find(p => p.basePresetId === 'look')!;
    expect(variant.categories).toHaveLength(1);
    expect(variant.categories[0]).toMatchObject({ source: 'dim', type: 'dimmer' });
    expect(selectedPresetId.value).toBe(variant.id);
    expect(layers.value).toEqual([]);

    executed[0]!.undo();
    expect(savedPresets.value.some(p => p.basePresetId === 'look')).toBe(false);
    expect(layers.value).toEqual([{ presetId: 'dim', fixtureIds: all }]);
  });
});

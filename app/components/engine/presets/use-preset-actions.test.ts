/**
 * Preset actions of the panel: a full capture (Save Preset, Overwrite of a
 * base preset) links unchanged layer slots against the active assignments
 * AND the active preset's own links; a variant overwrite stays a diff
 * against its resolved base (unchanged from the old panel).
 * `extractCategories` and `linkUnchangedLayerSlots` are mocked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import type { Command } from '~/components/engine/composables/use-history';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Preset, PresetCategory } from '~/utils/engine/preset-types';
import type { LayerAssignment } from '~/utils/layers/types';

vi.mock('~/stores/engine-store', () => ({ useEngineStore: () => { throw new Error('no store in tests'); } }));
const extractCategories = vi.fn();
vi.mock('~/components/engine/composables/use-presets', () => ({
  extractCategories: (...a: unknown[]) => extractCategories(...a),
}));
const linkUnchanged = vi.fn();
vi.mock('~/components/engine/composables/preset-layer-links', () => ({
  linkUnchangedLayerSlots: (...a: unknown[]) => linkUnchanged(...a),
}));
vi.mock('~/components/engine/composables/preset-activation', () => ({ toggleActivePreset: vi.fn() }));

const { usePresetActions } = await import('./use-preset-actions');

const captured: PresetCategory[] = [{ type: 'color', label: 'c', fixtureIds: [1], channels: [] }];
const linked: PresetCategory[] = [{ type: 'color', label: 'Red', fixtureIds: [1], channels: [], source: 'red', layer: 'steps' }];
const red: Preset = {
  id: 'red', name: 'Red', createdAt: '', categories: [], layer: 'steps',
  content: { layer: 'steps', parts: [{ category: 'color', values: { steps: [{ RED: 255 }], chaser: {} as never } }] },
};
const look: Preset = { id: 'look', name: 'Look', createdAt: '', categories: linked };
const variant: Preset = { id: 'var', name: 'V', createdAt: '', basePresetId: 'look', categories: [] };

/** Actions over `look` (active) with recording history. */
function setup(active = 'look', layers: LayerAssignment[] = []) {
  const savedPresets = ref<Preset[]>([red, look, variant]);
  const executed: Command[] = [];
  const actions = usePresetActions({
    fixtures: () => [{ id: 1, channels: [] }] as unknown as Fixture[],
    nodes: () => undefined,
    effects: () => [],
    activeLayers: () => layers,
    savedPresets,
    selectedPresetId: ref(active),
    history: { execute: (c: Command) => { c.execute(); executed.push(c); } },
    rename: { startRename: vi.fn() } as never,
    hasUnsaved: () => true,
    getVariants: id => savedPresets.value.filter(p => p.basePresetId === id),
    openPreset: ref(undefined),
  });
  return { actions, savedPresets };
}

beforeEach(() => {
  extractCategories.mockReset().mockReturnValue(captured);
  linkUnchanged.mockReset().mockReturnValue(linked);
});

describe('usePresetActions: overwrite keeps layer links', () => {
  it('overwriting a base preset links against its own source rows', () => {
    const { actions, savedPresets } = setup();
    actions.handleOverwrite(look);
    expect(extractCategories.mock.calls[0]![2]).toBeNull();
    expect(linkUnchanged.mock.calls[0]![1]).toEqual([{ presetId: 'red', fixtureIds: [1] }]);
    expect(savedPresets.value.find(p => p.id === 'look')!.categories).toEqual(linked);
  });

  it('overwriting a variant stays a diff against the resolved base', () => {
    const { actions } = setup('var');
    actions.handleOverwrite(variant);
    expect(extractCategories.mock.calls[0]![2]).toMatchObject({ id: 'look' });
    expect(linkUnchanged).not.toHaveBeenCalled();
  });

  it('Save Preset offers the active links and the assignments', () => {
    const { actions } = setup('look', [{ presetId: 'red', fixtureIds: [2] }]);
    actions.quickSave();
    expect(linkUnchanged.mock.calls[0]![1]).toEqual([
      { presetId: 'red', fixtureIds: [1] },
      { presetId: 'red', fixtureIds: [2] },
    ]);
  });
});

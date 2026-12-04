/**
 * Layers side wiring: applying a layer or variant opens its family's
 * entry, a jump to a variant opens its base, and the overwrite shortcut
 * prefers a layer on the Layers side and falls back to the preset.
 */
import { describe, expect, it, vi } from 'vitest';
import { computed, nextTick, ref } from 'vue';
import type { Preset } from '~/utils/engine/preset-types';
import type { LayerAssignment } from '~/utils/layers/types';

const overwriteCurrent = vi.fn();
vi.mock('./use-layer-edit', () => ({ useLayerEdit: () => ({ overwriteCurrent: (id: unknown) => overwriteCurrent(id) }) }));
vi.mock('./use-layer-focus', () => ({ useLayerFocus: () => ({ focusLayerElement: vi.fn() }) }));

const { useLayersSide } = await import('./use-layers-side');

const sweep: Preset = { id: 'sweep', name: 'Sweep', createdAt: '', categories: [], layer: 'motion' };
const fast: Preset = { id: 'fast', name: 'Fast', createdAt: '', categories: [], layer: 'motion', basePresetId: 'sweep', contentPatch: {} };

/** Layers side over sweep + its variant. */
function setup() {
  const activeLayers = ref<LayerAssignment[]>([]);
  const highlightedId = ref<string | null>(null);
  const side = ref<'presets' | 'layers'>('layers');
  const overwriteActivePreset = vi.fn();
  const state = useLayersSide({
    savedPresets: ref([sweep, fast]),
    activeLayers,
    unsavedChanges: ref([]),
    allFixtures: () => [],
    effects: () => [],
    history: { execute: vi.fn() },
    rename: {} as never,
    lists: { activeLayerIds: computed(() => new Set(activeLayers.value.map(a => a.presetId))) } as never,
    side,
    layerJump: { highlightedId } as never,
    selectFixtures: vi.fn(),
    overwriteActivePreset,
  });
  return { state, activeLayers, highlightedId, side, overwriteActivePreset };
}

describe('useLayersSide', () => {
  it('opens the base entry when a variant is applied', async () => {
    const { state, activeLayers } = setup();
    activeLayers.value = [{ presetId: 'fast', fixtureIds: [1] }];
    await nextTick();
    expect(state.openLayer.value).toBe('sweep');
  });

  it('opens the base entry on a jump to a variant', async () => {
    const { state, highlightedId } = setup();
    highlightedId.value = 'fast';
    await nextTick();
    expect(state.openLayer.value).toBe('sweep');
  });

  it('shortcut overwrites a layer on the Layers side, else the preset', () => {
    const { state, side, overwriteActivePreset } = setup();
    overwriteCurrent.mockReturnValue(true);
    state.overwriteShortcut();
    expect(overwriteActivePreset).not.toHaveBeenCalled();
    overwriteCurrent.mockReturnValue(false);
    state.overwriteShortcut();
    expect(overwriteActivePreset).toHaveBeenCalledTimes(1);
    side.value = 'presets';
    overwriteCurrent.mockClear();
    state.overwriteShortcut();
    expect(overwriteCurrent).not.toHaveBeenCalled();
    expect(overwriteActivePreset).toHaveBeenCalledTimes(2);
  });
});

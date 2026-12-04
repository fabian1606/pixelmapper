/**
 * Target rule L4 on this client (preset-layers plan §2.3, L4): the
 * selection, else the fixtures of the active preset, else every fixture
 * with the layer's category. Shared by every caller of `resolveLayerTarget`
 * (panel clicks, live buttons, section slots), so a group selected in the
 * scene tree counts as its fixtures everywhere.
 */
import type { Preset } from '~/utils/engine/preset-types';
import type { LayerFixtureId } from '~/utils/layers/types';
import { resolveLayerTarget } from '~/utils/layers/slots';
import { resolveLayerPreset } from '~/utils/layers/resolve';
import { useEngineStore } from '~/stores/engine-store';
import { coveredSelection } from '~/composables/live-ops/selection-ops';
import { NO_LAYERS, resolveActive } from './preset-stack';
import { settlePresetSelection } from './preset-transition';

/**
 * Fixture ids the current selection covers, group ids expanded into their
 * fixtures (as string keys; `resolveLayerTarget` matches either form).
 * Memoized per selection / scene change by `coveredSelection`.
 */
export function selectedFixtureKeys(): ReadonlySet<LayerFixtureId> {
  return coveredSelection();
}

/** Target rule L4 for `layer` (a variant is resolved first) with the current selection and active preset. */
export function layerTargetFor(layer: Preset): LayerFixtureId[] {
  settlePresetSelection();
  const engineStore = useEngineStore();
  const activeId = engineStore.selectedPresetId;
  const active = activeId ? engineStore.savedPresets.find(p => p.id === activeId) ?? null : null;
  return resolveLayerTarget({
    layer: resolveLayerPreset(layer, engineStore.savedPresets),
    selectedIds: selectedFixtureKeys(),
    // The active preset without layers (variants and `source` rows resolved, memoized).
    activePreset: active ? resolveActive(active, NO_LAYERS, engineStore.savedPresets, engineStore.flatFixtures) : null,
    fixtures: engineStore.flatFixtures,
  });
}

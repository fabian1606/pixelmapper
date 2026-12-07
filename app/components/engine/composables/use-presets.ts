import { ref } from 'vue';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Preset } from '~/utils/engine/preset-types';
import type { Effect } from '~/utils/effects/types';
import type { SceneNode } from '~/utils/engine/core/group';
import { extractCategories, hasCategoryChanges } from './preset-diff';
import { resolveActive } from './preset-stack';
import { newPrefixedId } from '~/utils/ids';

// Re-export for consumers that import extractCategories from this module
export { extractCategories } from './preset-diff';

import { storeToRefs } from 'pinia';
import { useEngineStore } from '~/stores/engine-store';

// ─── Composable ───────────────────────────────────────────────────────────────

/**
 * Global preset state composable (singleton).
 *
 * All methods receive the project's effect list (`engineStore.effects`) so
 * that effects (motion + texture) are included in preset saves and
 * unsaved-change detection.
 */
export function usePresets() {
  const store = useEngineStore();
  const { savedPresets, selectedPresetId, activeLayers } = storeToRefs(store);

  function getActivePreset(): Preset | null {
    return selectedPresetId.value
      ? (savedPresets.value.find((p) => p.id === selectedPresetId.value) ?? null)
      : null;
  }

  /**
   * The active composite: the resolved preset plus the active layer
   * assignments (preset-layers plan §3.1), so unsaved changes compare against
   * preset + layers. Memoized in `resolveActive`; without layers it is
   * exactly `resolvePreset` of the active preset.
   */
  function getActivePresetResolved(): Preset | null {
    return resolveActive(getActivePreset(), activeLayers.value, savedPresets.value, store.flatFixtures);
  }

  function getUnsavedChanges(fixtures: Fixture[], effects: readonly Effect[] = [], nodes?: SceneNode[]) {
    // Step gradients count here: a programmed gradient can be saved as a
    // values layer, and an applied gradient layer is no unsaved change.
    return extractCategories(fixtures, effects, getActivePresetResolved(), nodes, { stepGradients: true });
  }

  /** Same as `getUnsavedChanges(...).length > 0`, without building row labels. */
  function hasUnsavedChanges(fixtures: Fixture[], effects: readonly Effect[] = []): boolean {
    return hasCategoryChanges(fixtures, effects, getActivePresetResolved(), { stepGradients: true });
  }


  function savePreset(name: string, fixtures: Fixture[], effects: readonly Effect[], nodes?: SceneNode[]): Preset {
    // UUID so presets created on different (offline) clients never collide (ADR 0004 D6).
    const id = newPrefixedId('preset');
    const preset: Preset = {
      id,
      name,
      createdAt: new Date().toISOString(),
      categories: extractCategories(fixtures, effects, null, nodes),
    };
    // The array is replaced, never mutated: `resolvePreset` / `resolveActive`
    // / `layerUsageCounts` memoize on its identity.
    savedPresets.value = [...savedPresets.value, preset];
    selectedPresetId.value = id;
    return preset;
  }

  function overwritePreset(id: string, fixtures: Fixture[], effects: readonly Effect[], nodes?: SceneNode[]): Preset | null {
    const idx = savedPresets.value.findIndex((p) => p.id === id);
    if (idx === -1) return null;
    // New preset object in a new array (memo keys, see `savePreset`).
    const preset = { ...savedPresets.value[idx]!, categories: extractCategories(fixtures, effects, null, nodes) };
    const next = [...savedPresets.value];
    next[idx] = preset;
    savedPresets.value = next;
    return preset;
  }

  function deletePreset(id: string): void {
    const next = savedPresets.value.filter((p) => p.id !== id);
    if (next.length !== savedPresets.value.length) savedPresets.value = next;
    if (selectedPresetId.value === id) selectedPresetId.value = null;
  }

  return {
    savedPresets,
    selectedPresetId,
    activeLayers,
    getActivePreset,
    getActivePresetResolved,
    getUnsavedChanges,
    hasUnsavedChanges,
    savePreset,
    overwritePreset,
    deletePreset,
  };
}

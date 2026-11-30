import { ref } from 'vue';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Preset } from '~/utils/engine/preset-types';
import type { Effect } from '~/utils/effects/types';
import type { SceneNode } from '~/utils/engine/core/group';
import { extractCategories, hasCategoryChanges } from './preset-diff';
import { resolvePreset } from './preset-resolve';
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
  const { savedPresets, selectedPresetId } = storeToRefs(store);

  function getActivePreset(): Preset | null {
    return selectedPresetId.value
      ? (savedPresets.value.find((p) => p.id === selectedPresetId.value) ?? null)
      : null;
  }

  function getActivePresetResolved(): Preset | null {
    const raw = getActivePreset();
    return raw ? resolvePreset(raw, savedPresets.value) : null;
  }

  function getUnsavedChanges(fixtures: Fixture[], effects: readonly Effect[] = [], nodes?: SceneNode[]) {
    return extractCategories(fixtures, effects, getActivePresetResolved(), nodes);
  }

  /** Same as `getUnsavedChanges(...).length > 0`, without building row labels. */
  function hasUnsavedChanges(fixtures: Fixture[], effects: readonly Effect[] = []): boolean {
    return hasCategoryChanges(fixtures, effects, getActivePresetResolved());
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
    savedPresets.value.push(preset);
    selectedPresetId.value = id;
    return preset;
  }

  function overwritePreset(id: string, fixtures: Fixture[], effects: readonly Effect[], nodes?: SceneNode[]): Preset | null {
    const preset = savedPresets.value.find((p) => p.id === id);
    if (!preset) return null;
    preset.categories = extractCategories(fixtures, effects, null, nodes);
    return preset;
  }

  function deletePreset(id: string): void {
    const idx = savedPresets.value.findIndex((p) => p.id === id);
    if (idx !== -1) savedPresets.value.splice(idx, 1);
    if (selectedPresetId.value === id) selectedPresetId.value = null;
  }

  return {
    savedPresets,
    selectedPresetId,
    getActivePreset,
    getActivePresetResolved,
    getUnsavedChanges,
    hasUnsavedChanges,
    savePreset,
    overwritePreset,
    deletePreset,
  };
}

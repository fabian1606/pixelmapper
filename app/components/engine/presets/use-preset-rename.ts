/**
 * Inline rename of presets and layers in the presets panel: one entry is
 * renamed at a time; confirming writes an undoable metadata change.
 */
import { ref, type Ref } from 'vue';
import type { Command } from '~/components/engine/composables/use-history';
import type { Preset } from '~/utils/engine/preset-types';
import { UpdatePresetMetadataCommand } from '~/components/engine/commands/update-preset-metadata-command';

/** Dependencies of the rename state. */
export interface PresetRenameDeps {
  savedPresets: Ref<Preset[]>;
  history: { execute(command: Command): void };
}

/** Rename state + actions (provided to the list components). */
export function usePresetRename(deps: PresetRenameDeps) {
  /** Id of the entry being renamed, or null. */
  const renamingId = ref<string | null>(null);
  /** Text of the rename input. */
  const renameValue = ref('');

  /** Starts renaming `preset` (the name field focuses itself). */
  function startRename(preset: Preset) {
    renamingId.value = preset.id;
    renameValue.value = preset.name;
  }

  /** Leaves rename mode without saving. */
  function cancelRename() {
    renamingId.value = null;
  }

  /** Saves the typed name (empty → "Untitled") as one undo step. */
  function confirmRename() {
    const id = renamingId.value;
    if (!id) return;
    renamingId.value = null;
    const preset = deps.savedPresets.value.find(p => p.id === id);
    if (!preset) return;
    const newName = renameValue.value.trim() || 'Untitled';
    if (newName === preset.name) return;
    deps.history.execute(new UpdatePresetMetadataCommand(
      id,
      { name: preset.name },
      { name: newName },
      () => deps.savedPresets.value,
      (presets) => { deps.savedPresets.value = presets; },
    ));
  }

  return { renamingId, renameValue, startRename, cancelRename, confirmRename };
}

/** Return type of `usePresetRename`. */
export type PresetRename = ReturnType<typeof usePresetRename>;

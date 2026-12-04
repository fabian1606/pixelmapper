/**
 * Layer entry actions of the Layers side: apply / remove (target rule L4),
 * rename and delete, plus the context menu with the same entries presets
 * use (a variant's says "Delete Variant"). Deleting a layer that presets
 * use asks first (the core confirm dialog) and names how many presets get a
 * copy of its content. Deleting a base layer leaves its variants as
 * deleting a base preset does (the logic layer handles them).
 */
import type { Ref } from 'vue';
import { Trash2 } from 'lucide-vue-next';
import type { Command } from '~/components/engine/composables/use-history';
import type { Preset } from '~/utils/engine/preset-types';
import { toggleLayer, setLayerAssignment } from '~/components/engine/composables/layer-activation';
import { DeletePresetCommand } from '~/components/engine/commands/preset-commands';
import type { ContextMenuItemOption } from '~/composables/useGlobalContextMenu';
import { requestConfirm } from '~/composables/use-confirm-dialog';
import { deleteLayerMessage } from './slot-rows';
import type { PresetRename } from './use-preset-rename';

/** Dependencies of the layer actions. */
export interface LayerActionDeps {
  savedPresets: Ref<Preset[]>;
  history: { execute(command: Command): void };
  rename: PresetRename;
  /** Ids of the assigned layers (active state). */
  isActive: (presetId: string) => boolean;
  /** Number of presets referencing a layer (`layerUsageCounts`). */
  usageCount: (presetId: string) => number;
}

/** Layer actions bound to the panel state. */
export function useLayerActions(deps: LayerActionDeps) {
  /** Click on an entry: apply with the target rule, or remove when already on the whole target. */
  function toggle(layer: Preset) {
    toggleLayer(layer.id);
  }

  /**
   * Deletes a layer (undoable). The selected-preset setter is a no-op: a
   * layer is never the active preset, and undo must not make it one. Its
   * assignments are dropped (activation is not undoable); presets that
   * reference it get its content copied in by `DeletePresetCommand`.
   */
  function deleteLayerNow(layer: Preset) {
    if (deps.isActive(layer.id)) setLayerAssignment(layer.id, null);
    deps.history.execute(new DeletePresetCommand(
      layer,
      () => deps.savedPresets.value,
      (presets) => { deps.savedPresets.value = presets; },
      () => null,
      () => {},
    ));
  }

  /**
   * Delete from the menu: an unused layer goes right away (as presets do);
   * a used one asks first, naming how many presets get a copy.
   */
  async function deleteLayer(layer: Preset) {
    const count = deps.usageCount(layer.id);
    if (count > 0) {
      const confirmed = await requestConfirm({
        title: `Delete "${layer.name}"?`,
        message: deleteLayerMessage(layer.name, count),
        confirmLabel: 'Delete',
        destructive: true,
      });
      if (!confirmed) return;
    }
    deleteLayerNow(layer);
  }

  /** Context-menu entries of a layer entry (same entries as presets). */
  function layerMenuOptions(layer: Preset): ContextMenuItemOption[] {
    const active = deps.isActive(layer.id);
    return [
      { label: active ? 'Remove' : 'Apply', variant: active ? 'destructive' : 'default', action: () => toggle(layer) },
      { isSeparator: true },
      { label: 'Rename', action: () => deps.rename.startRename(layer) },
      { isSeparator: true },
      { label: layer.basePresetId ? 'Delete Variant' : 'Delete Layer', icon: Trash2, variant: 'destructive', action: () => { void deleteLayer(layer); } },
    ];
  }

  return { toggle, deleteLayer, deleteLayerNow, layerMenuOptions };
}

/** Return type of `useLayerActions`. */
export type LayerActions = ReturnType<typeof useLayerActions>;

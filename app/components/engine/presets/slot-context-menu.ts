/**
 * Right-click menu of a row in an expanded preset (replaces the former
 * chevron dropdown): the slot actions as options of the app's global
 * context menu, like every other context menu in the workspace.
 *
 * - Linked row: "Unlink" writes the layer's values into the preset as a copy
 *   (`detachSlot`) and drops the reference.
 * - Inline row: "Save as layer" (refused with the reason in the label when
 *   the slot cannot be abstracted).
 * - "Link layer" lists the layers that fit the slot (variants indented),
 *   the current one marked.
 * - "Remove" clears the slot.
 *
 * Built on right-click only, so the layer list and the `abstractLayer`
 * check cost nothing while the list renders.
 */
import { Check, Link2, Link2Off, Save, Trash2 } from 'lucide-vue-next';
import type { ContextMenuItemOption } from '~/composables/useGlobalContextMenu';
import type { Preset, PresetCategory } from '~/utils/engine/preset-types';
import { slotLayerChoices, slotOfRow } from './slot-rows';
import type { SlotMenu } from './use-slot-menu';

/** What the menu needs from the panel. */
export interface SlotContextMenuDeps {
  slotMenu: SlotMenu;
  /** Presets with layer variants resolved (for the layer choices). */
  resolvedPresets: readonly Preset[];
}

/** Options of the slot's context menu for `row` of `preset` (`linked` = the referenced layer). */
export function slotContextMenuOptions(
  deps: SlotContextMenuDeps,
  preset: Preset,
  row: PresetCategory,
  linked: Preset | null,
): ContextMenuItemOption[] {
  const { slotMenu } = deps;
  const options: ContextMenuItemOption[] = [];

  if (linked) {
    // Linked: drop the reference, keep the values as a copy in the preset.
    options.push({ label: 'Unlink', icon: Link2Off, action: () => slotMenu.detach(preset, row) });
  }
  else {
    // Inline: turn the slot into a layer the preset then references.
    const result = slotMenu.abstractSlot(preset, row);
    options.push({
      label: result.ok ? 'Save as layer' : 'Save as layer (values differ between fixtures)',
      icon: Save,
      disabled: !result.ok,
      action: () => slotMenu.saveAsLayer(preset, row),
    });
  }

  // Layers that fit the slot; the current one is marked.
  const choices = slotLayerChoices(deps.resolvedPresets, slotOfRow(row));
  if (choices.length > 0) {
    options.push({
      label: linked ? 'Link other layer' : 'Link layer',
      icon: Link2,
      children: choices.map(layer => ({
        label: layer.basePresetId ? `  ${layer.name}` : layer.name,
        icon: row.source === layer.id ? Check : undefined,
        action: () => slotMenu.chooseLayer(preset, row, layer.id),
      })),
    });
  }

  options.push({ isSeparator: true });
  options.push({ label: 'Remove', icon: Trash2, variant: 'destructive', action: () => slotMenu.remove(preset, row) });
  return options;
}

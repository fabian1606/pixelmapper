/**
 * Slot menu of an expanded preset (preset-layers plan phase 4, UX wireframe
 * "Slots im aufgeklappten Preset"): swap the layer of a slot, detach a
 * linked slot into a copy, remove the slot, or save an inline slot as a new
 * layer the preset then references.
 *
 * Every change is one `OverwritePresetCommand` (old categories → new
 * categories, plan §11) built from E's pure slot functions. When the preset
 * is part of the active state the command is wrapped so execute and undo
 * re-apply that slot on the fixtures right away (`active-slot-refresh.ts`).
 *
 * Nothing here runs in a computed: every function is called on click (or
 * while the menu is open, for the "Save as layer" check).
 */
import type { Ref } from 'vue';
import type { Command } from '~/components/engine/composables/use-history';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Preset, PresetCategory } from '~/utils/engine/preset-types';
import type { AbstractLayerResult } from '~/utils/layers/types';
import { abstractLayer } from '~/utils/layers/abstract';
import { clearSlot, detachSlot, setSlotSource, slotRows } from '~/components/engine/composables/preset-layer-links';
import { NO_LAYERS, resolveActive } from '~/components/engine/composables/preset-stack';
import { OverwritePresetCommand } from '~/components/engine/commands/preset-commands';
import { createBatchCommand } from '~/components/engine/commands/composite-command';
import type { SerializableCommand } from '~/components/engine/commands/serializable-command';
import { buildLayerPreset, saveLayerPresetCommand, takenLayerNames } from './layer-preset-factory';
import { withActiveSlotRefresh } from './active-slot-refresh';
import { isInActiveChain, slotOfRow } from './slot-rows';

/** Dependencies (injected so the actions are testable without the store). */
export interface SlotMenuDeps {
  savedPresets: Ref<Preset[]>;
  /** All fixtures of the project. */
  fixtures: () => readonly Fixture[];
  selectedPresetId: Readonly<Ref<string | null>>;
  history: { execute(command: Command): void };
}

/** Slot menu actions bound to the panel state. */
export function useSlotMenu(deps: SlotMenuDeps) {
  /** Current preset list (functions of plan §11 take a mutable array type). */
  const presets = () => deps.savedPresets.value;

  /** Setter of the preset list for the commands. */
  const setPresets = (next: Preset[]) => { deps.savedPresets.value = next; };

  /** Overwrite command of `preset` with new categories. */
  function overwriteCommand(preset: Preset, next: PresetCategory[]): OverwritePresetCommand {
    return new OverwritePresetCommand(preset.id, preset.name, preset.categories, next, presets, setPresets);
  }

  /**
   * Executes `inner` as one undo step; refreshes the row's slot on its
   * fixtures while `preset` belongs to the active state.
   */
  function commit(preset: Preset, row: PresetCategory, inner: SerializableCommand) {
    const scope = { slot: slotOfRow(row), fixtureIds: row.fixtureIds };
    const affects = () => isInActiveChain(preset.id, deps.selectedPresetId.value, presets());
    deps.history.execute(withActiveSlotRefresh(inner, scope, affects));
  }

  /** Picks another layer (or variant) for the slot: the row becomes a `source` row. */
  function chooseLayer(preset: Preset, row: PresetCategory, layerId: string) {
    if (row.source === layerId) return;
    const next = setSlotSource(preset, slotOfRow(row), row.fixtureIds, layerId, presets(), deps.fixtures());
    commit(preset, row, overwriteCommand(preset, next));
  }

  /** "Detach (copy into preset)": the linked slot becomes an inline copy. */
  function detach(preset: Preset, row: PresetCategory) {
    if (!row.source) return;
    const next = detachSlot(preset, slotOfRow(row), row.fixtureIds, presets(), deps.fixtures());
    commit(preset, row, overwriteCommand(preset, next));
  }

  /** "Remove": the slot is no longer part of the preset on these fixtures. */
  function remove(preset: Preset, row: PresetCategory) {
    const next = clearSlot(preset, slotOfRow(row), row.fixtureIds, presets(), deps.fixtures());
    commit(preset, row, overwriteCommand(preset, next));
  }

  /**
   * `abstractLayer` over the slot's rows of the resolved preset (input of
   * "Save as layer"; tells why it is refused, e.g. `values-differ`).
   */
  function abstractSlot(preset: Preset, row: PresetCategory): AbstractLayerResult {
    const slot = slotOfRow(row);
    const fixtures = deps.fixtures();
    const resolved = resolveActive(preset, NO_LAYERS, presets(), fixtures);
    if (!resolved) return { ok: false, reason: 'empty' };
    const rows = slotRows(resolved, slot, row.fixtureIds);
    return abstractLayer({ layer: slot.layer, category: slot.category, rows, fixtures });
  }

  /**
   * "Save as layer" of an inline row: saves the slot as a new layer preset
   * and makes the preset reference it — one undo step. Returns the new
   * layer, or null when the slot cannot be abstracted.
   */
  function saveAsLayer(preset: Preset, row: PresetCategory): Preset | null {
    if (row.source) return null;
    const result = abstractSlot(preset, row);
    if (!result.ok) return null;
    const slot = slotOfRow(row);
    const layer = buildLayerPreset(slot.layer, result.content, takenLayerNames(presets(), slot.layer));
    // The new layer is not saved yet when the rows are built: pass it along.
    const next = setSlotSource(preset, slot, row.fixtureIds, layer.id, [...presets(), layer], deps.fixtures());
    const batch = createBatchCommand(
      [saveLayerPresetCommand(layer, deps.savedPresets), overwriteCommand(preset, next)],
      `Save "${layer.name}" as Layer`,
    );
    commit(preset, row, batch);
    return layer;
  }

  return { chooseLayer, detach, remove, abstractSlot, saveAsLayer };
}

/** Return type of `useSlotMenu`. */
export type SlotMenu = ReturnType<typeof useSlotMenu>;

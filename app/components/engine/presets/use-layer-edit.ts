/**
 * Editing layers from the Layers side, the way presets are edited:
 *
 * - **Overwrite** ("Overwrite Layer with current changes"): shown while the
 *   layer (or variant) is assigned and its slot has unsaved changes on the
 *   fixtures it is applied to; writes the current state of the slot into it
 *   (`overwriteActiveLayer`, shared with the change bar's "Update").
 * - **Create Variant**: shown on a layer while it or one of its variants is
 *   assigned with unsaved slot changes; saves the current slot state as a
 *   new variant (a patch against the layer), assigns it in place of the
 *   active entry and starts its rename.
 * - **Shortcut** `design.overwritePreset` on the Layers side.
 *
 * Performance (plan §10): `unsavedIndex` is one pass over the panel's
 * unsaved rows, in a computed next to (not inside) the unsaved-changes one;
 * the per-entry checks are map lookups. `abstractSlotState` runs on click.
 */
import { computed, nextTick, type Ref } from 'vue';
import type { Command } from '~/components/engine/composables/use-history';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Effect } from '~/utils/effects/types';
import type { Preset, PresetCategory } from '~/utils/engine/preset-types';
import type { LayerAssignment, LayerFixtureId } from '~/utils/layers/types';
import { layerCategoriesOf, layerSlotsOf } from '~/utils/layers/slots';
import { mergeLayerParts } from '~/utils/layers/parts';
import { resolvedPresetMap } from '~/utils/layers/resolve';
import { layerVariantsOf } from '~/utils/layers/variants';
import { setLayerAssignment } from '~/components/engine/composables/layer-activation';
import { abstractSlotState, overwriteActiveLayer, slotHasUnsaved, slotUnsavedIndex } from '~/components/engine/composables/layer-overwrite';
import { createLayerVariant, layerRootId, saveLayerPresetCommand } from './layer-preset-factory';
import type { PresetRename } from './use-preset-rename';
import { reportLayerRefusal } from './layer-refusal';

/** Dependencies (injected so the logic is testable without the stores). */
export interface LayerEditDeps {
  savedPresets: Ref<Preset[]>;
  activeLayers: Readonly<Ref<readonly LayerAssignment[] | undefined>>;
  /** The panel's one unsaved-changes computed. */
  unsavedChanges: Readonly<Ref<readonly PresetCategory[]>>;
  /** All fixtures of the project (`flatFixtures`). */
  allFixtures: () => readonly Fixture[];
  /** The project's effect list. */
  effects: () => readonly Effect[];
  history: { execute(command: Command): void };
  rename: PresetRename;
}

/** Layer editing bound to the panel state. */
export function useLayerEdit(deps: LayerEditDeps) {
  /** slot → fixtures with unsaved rows (one pass per unsaved-changes update). */
  const unsavedIndex = computed(() => slotUnsavedIndex(deps.unsavedChanges.value));

  /** Layer id → fixtures it is assigned to (union of its assignments). */
  const assigned = computed(() => {
    const out = new Map<string, LayerFixtureId[]>();
    for (const a of deps.activeLayers.value ?? []) {
      const list = out.get(a.presetId);
      if (list) list.push(...a.fixtureIds);
      else out.set(a.presetId, [...a.fixtureIds]);
    }
    return out;
  });

  /** True while `layerId` is assigned and one of its slots has unsaved changes on its fixtures. */
  function hasUnsavedChanges(layerId: string): boolean {
    const ids = assigned.value.get(layerId);
    if (!ids || ids.length === 0) return false;
    const layer = resolvedPresetMap(deps.savedPresets.value).get(layerId);
    if (!layer) return false;
    return layerSlotsOf(layer).some(slot => slotHasUnsaved(unsavedIndex.value, slot, ids));
  }

  /** Overwrite affordance of a layer or variant entry. */
  function canOverwrite(layer: Preset): boolean {
    return hasUnsavedChanges(layer.id);
  }

  /** The base or variant of `root`'s family that is active with unsaved slot changes (null: none). */
  function activeFamilyMember(root: Preset): string | null {
    const ids = [root.id, ...layerVariantsOf(root.id, deps.savedPresets.value).map(v => v.id)];
    return ids.find(hasUnsavedChanges) ?? null;
  }

  /** "Create Variant" affordance of a base layer entry. */
  function canCreateVariant(root: Preset): boolean {
    return activeFamilyMember(root) !== null;
  }

  /** Overwrites the layer / variant with the current state of its slot. */
  function overwrite(layer: Preset): boolean {
    const result = overwriteActiveLayer(layer.id, deps.history);
    if (!result.ok) reportLayerRefusal(result.reason, 'Could not overwrite the layer', 'category' in result ? result.category : undefined);
    return result.ok;
  }

  /**
   * New variant of `base`'s family from the current state of the active
   * member's slots (all its categories) on its fixtures, merged over the
   * root's parts; assigned to the same fixtures, then renamed inline.
   */
  function createVariant(base: Preset): Preset | null {
    const resolved = resolvedPresetMap(deps.savedPresets.value);
    const root = resolved.get(layerRootId(base));
    const memberId = root ? activeFamilyMember(root) : null;
    const member = memberId ? resolved.get(memberId) : undefined;
    const ids = memberId ? assigned.value.get(memberId) : undefined;
    if (!root?.layer || !root.content || !member || !ids) return null;
    const result = abstractSlotState(root.layer, layerCategoriesOf(member), ids, deps.allFixtures(), deps.effects());
    if (!result.ok) {
      reportLayerRefusal(result.reason, 'Could not create the variant', result.category);
      return null;
    }
    const content = mergeLayerParts(root.content, result.content);
    const variant = createLayerVariant(root, content, deps.savedPresets.value);
    if (!variant) return null;
    deps.history.execute(saveLayerPresetCommand(variant, deps.savedPresets));
    // The variant takes over the slots on the same fixtures.
    setLayerAssignment(variant.id, ids);
    nextTick(() => deps.rename.startRename(variant));
    return variant;
  }

  /**
   * Shortcut `design.overwritePreset` on the Layers side: the open entry's
   * family member with unsaved changes, else the only active layer with
   * unsaved changes. Returns false when there is no such layer (the
   * caller then overwrites the active preset as before).
   */
  function overwriteCurrent(openLayerId: string | undefined): boolean {
    let target: string | null = null;
    const open = openLayerId ? deps.savedPresets.value.find(p => p.id === openLayerId) : undefined;
    if (open) target = activeFamilyMember(open);
    if (!target) {
      const candidates = [...assigned.value.keys()].filter(hasUnsavedChanges);
      if (candidates.length === 1) target = candidates[0]!;
    }
    const layer = target ? deps.savedPresets.value.find(p => p.id === target) : undefined;
    if (!layer) return false;
    overwrite(layer);
    return true;
  }

  return { unsavedIndex, hasUnsavedChanges, canOverwrite, canCreateVariant, overwrite, createVariant, overwriteCurrent };
}

/** Return type of `useLayerEdit`. */
export type LayerEdit = ReturnType<typeof useLayerEdit>;

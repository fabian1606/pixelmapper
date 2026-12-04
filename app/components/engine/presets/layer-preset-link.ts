/**
 * Saving a layer from what the active preset runs links the preset to it
 * (instead of assigning the layer): the preset's own rows of the saved
 * slots become `source` rows that reference the new layer, so the preset
 * keeps looking the same, the layer counts as used ("1 preset") and as
 * active (the composite takes it from the preset).
 *
 * Linked only when it is clean: EVERY part of the new layer runs unchanged
 * from the active preset's own rows on its fixtures — no unsaved rows of the
 * slot there, and the composite rows of the slot there are the preset's own
 * (not supplied by a layer / assignment; an inline copy left by "Unlink"
 * counts as own) and cover every fixture.
 * A mixed case (one part edited or from elsewhere) is not linked at all; the
 * layer is assigned as before. A layer assignment fills all its parts on its
 * fixtures, so "link some parts, assign the others" would overlap.
 *
 * The owner is the active preset itself; for a variant whose slot comes
 * from its base, the `source` row goes into the variant (it overrides the
 * base on those fixtures; the base stays untouched).
 *
 * Runs on click only.
 */
import type { Ref } from 'vue';
import type { Command } from '~/components/engine/composables/use-history';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Preset, PresetCategory } from '~/utils/engine/preset-types';
import type { LayerContent, LayerFixtureId, LayerSlot } from '~/utils/layers/types';
import { setSlotSource } from '~/components/engine/composables/preset-layer-links';
import { rowInSlot } from '~/components/engine/composables/preset-slots';
import { slotHasUnsaved, slotUnsavedIndex } from '~/components/engine/composables/layer-overwrite';
import { rowCarriesLayer } from './layer-save-rows';
import { OverwritePresetCommand } from '~/components/engine/commands/preset-commands';
import { createBatchCommand } from '~/components/engine/commands/composite-command';
import { saveLayerPresetCommand } from './layer-preset-factory';
import { withActiveSlotRefresh } from './active-slot-refresh';
import { isInActiveChain } from './slot-rows';

/** One slot of the new layer and the fixtures the preset links it on. */
export interface PresetLinkSlot {
  slot: LayerSlot;
  fixtureIds: LayerFixtureId[];
}

/** Arguments of `presetLinkPlan`. */
export interface PresetLinkPlanArgs {
  /** Content of the new layer. */
  content: LayerContent;
  /** Current rows of the layer's kind it was abstracted from (selection-restricted). */
  rows: readonly PresetCategory[];
  /** Active composite (preset + layers). */
  composite: Preset | null;
  /** The panel's unsaved changes (against the composite). */
  unsaved: readonly PresetCategory[];
  /** Whether a composite row is supplied by a layer (default: it carries `layer`). */
  fromLayer?: (row: PresetCategory) => boolean;
}

/**
 * Slots to link with their fixtures when every part of `content` runs
 * unchanged from the composite's own (non-layer) rows; null otherwise.
 */
export function presetLinkPlan(args: PresetLinkPlanArgs): PresetLinkSlot[] | null {
  const { content, rows, composite } = args;
  if (!composite || content.parts.length === 0) return null;
  const unsaved = slotUnsavedIndex(args.unsaved);
  const fromLayer = args.fromLayer ?? rowCarriesLayer;
  const plan: PresetLinkSlot[] = [];
  for (const part of content.parts) {
    const slot: LayerSlot = { layer: content.layer, category: part.category };
    const ids = new Map<string, LayerFixtureId>();
    for (const row of rows) if (rowInSlot(row, slot)) for (const id of row.fixtureIds) ids.set(String(id), id);
    if (ids.size === 0) return null;
    const fixtureIds = [...ids.values()];
    if (slotHasUnsaved(unsaved, slot, fixtureIds)) return null;
    const own = new Set<string>();
    for (const row of composite.categories) {
      if (!rowInSlot(row, slot) || !row.fixtureIds.some(id => ids.has(String(id)))) continue;
      if (fromLayer(row)) return null; // from a layer or an assignment
      for (const id of row.fixtureIds) own.add(String(id));
    }
    if (![...ids.keys()].every(k => own.has(k))) return null;
    plan.push({ slot, fixtureIds });
  }
  return plan;
}

/** Arguments of `presetLinkCommand`. */
export interface PresetLinkCommandArgs {
  /** The preset that gets the `source` rows (the active preset, as stored). */
  owner: Preset;
  /** The new layer. */
  layer: Preset;
  plan: readonly PresetLinkSlot[];
  savedPresets: Ref<Preset[]>;
  fixtures: readonly Fixture[];
  /** Active preset id (the refresh runs while the owner is in the active chain). */
  selectedPresetId: () => string | null;
}

/**
 * ONE undo step: save the layer and overwrite the owner's rows of the
 * planned slots by `source` rows of it (`setSlotSource` per slot), wrapped
 * so execute / undo re-apply those slots while the owner is active (same
 * pattern as the slot menu's "Save as layer").
 */
export function presetLinkCommand(args: PresetLinkCommandArgs): Command {
  const { owner, layer, plan, savedPresets } = args;
  const presets = [...savedPresets.value, layer];
  let current: Preset = owner;
  for (const { slot, fixtureIds } of plan) {
    current = { ...current, categories: setSlotSource(current, slot, fixtureIds, layer.id, presets, args.fixtures) };
  }
  const overwrite = new OverwritePresetCommand(
    owner.id, owner.name, owner.categories, current.categories,
    () => savedPresets.value, (next) => { savedPresets.value = next; },
  );
  const batch = createBatchCommand([saveLayerPresetCommand(layer, savedPresets), overwrite], `Save "${layer.name}" as Layer`);
  return withActiveSlotRefresh(
    batch,
    { slot: plan.map(p => p.slot) },
    () => isInActiveChain(owner.id, args.selectedPresetId(), savedPresets.value),
  );
}

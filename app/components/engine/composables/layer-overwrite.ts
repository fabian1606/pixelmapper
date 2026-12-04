/**
 * "Overwrite a layer with the current state" (preset-layers plan, layers
 * editable like presets). Shared by the overwrite button / shortcut of a
 * layer entry on the Layers side and the "Update" of the effect panel's
 * change bar, so both build the same content and the same command:
 *
 * 1. `abstractSlotState`: the full current programmer state of the layer's
 *    kind on its fixtures, for some or all categories (a snapshot, step
 *    gradients included) → `abstractLayer` (one part per category; refuses
 *    `values-differ`, plan L7). Re-captured parts replace the layer's parts
 *    of the same category (`mergeLayerParts`), the others stay;
 * 2. `layerUpdateCommand`: `UpdateLayerContentCommand` (a variant updates
 *    its patch, a base its content) wrapped so execute / undo re-apply the
 *    slot while it is active (`active-slot-refresh.ts`).
 *
 * `slotUnsavedIndex` / `slotHasUnsaved` tell whether a slot has unsaved
 * changes on a fixture set (when the overwrite affordance shows). They read
 * the panel's one unsaved-changes list; nothing here runs per frame, and
 * `abstractSlotState` runs on click only.
 */
import type { Command } from '~/components/engine/composables/use-history';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Effect, EffectLayer } from '~/utils/effects/types';
import type { Preset, PresetCategory, PresetCategoryType } from '~/utils/engine/preset-types';
import type { AbstractLayerError, AbstractLayerResult, LayerContent, LayerFixtureId, LayerSlot } from '~/utils/layers/types';
import { abstractLayer } from '~/utils/layers/abstract';
import { resolvedPresetMap } from '~/utils/layers/resolve';
import { mergeLayerParts } from '~/utils/layers/parts';
import { layerCategoriesOf, layerSlotsOf } from '~/utils/layers/slots';
import { UpdateLayerContentCommand } from '~/components/engine/commands/layer-commands';
import { withActiveSlotRefresh } from '~/components/engine/presets/active-slot-refresh';
import { useEngineStore } from '~/stores/engine-store';
import { extractCategories } from './preset-diff';
import { rowLayer, slotKey } from './preset-slots';
import { assignedFixtureIds, layerLiveEffects } from './layer-live-effect';

/** Extract options: step gradients are part of a values slot. */
const GRADIENTS = { stepGradients: true } as const;

// ── Content ──────────────────────────────────────────────────────────────────

/**
 * `abstractLayer` over the full current state of the kind `layer` on
 * `fixtureIds` (a snapshot, not the diff: the diff only names the changed
 * channels), restricted to `categories` (null = every category running).
 */
export function abstractSlotState(
  layer: EffectLayer,
  categories: readonly PresetCategoryType[] | null,
  fixtureIds: readonly LayerFixtureId[],
  allFixtures: readonly Fixture[],
  effects: readonly Effect[],
): AbstractLayerResult {
  const ids = new Set(fixtureIds.map(String));
  const fixtures = allFixtures.filter(f => ids.has(String(f.id)));
  const rows = extractCategories(fixtures, effects, null, undefined, GRADIENTS)
    .filter(r => rowLayer(r) === layer && (!categories || categories.includes(r.type)));
  if (categories && categories.length === 1) {
    return abstractLayer({ layer, category: categories[0], rows, fixtures: allFixtures });
  }
  return abstractLayer({ layer, rows, fixtures: allFixtures });
}

// ── Command ──────────────────────────────────────────────────────────────────

/** Arguments of `layerUpdateCommand`. */
export interface LayerUpdateArgs {
  /** Layer or variant to update. */
  layerId: string;
  /** Its new full content. */
  content: LayerContent;
  /** Slots re-applied while the change is visible. */
  slots: readonly LayerSlot[];
  getSavedPresets: () => Preset[];
  setSavedPresets: (presets: Preset[]) => void;
  /** Whether the layer shows right now (default: yes). */
  affectsActive?: () => boolean;
}

/**
 * Undoable update of a layer's content (a variant: its patch), re-applying
 * the slot while it is active. Null for an unknown layer or one without
 * resolvable content.
 */
export function layerUpdateCommand(args: LayerUpdateArgs): Command | null {
  const before = resolvedPresetMap(args.getSavedPresets()).get(args.layerId)?.content;
  if (!before) return null;
  const command = new UpdateLayerContentCommand(args.layerId, before, args.content, args.getSavedPresets, args.setSavedPresets);
  return withActiveSlotRefresh(command, { slot: args.slots }, args.affectsActive ?? (() => true));
}

/** Why an overwrite did not happen. */
export type LayerOverwriteRefusal = AbstractLayerError | 'inactive';

/** Result of `overwriteActiveLayer`. */
export type LayerOverwriteResult = { ok: true } | { ok: false; reason: LayerOverwriteRefusal; category?: PresetCategoryType };

/**
 * Overwrites the active layer `layerId` with the current state of all its
 * parts on the fixtures it is applied to (engine store; one undo step).
 * Parts with nothing running keep their content.
 */
export function overwriteActiveLayer(layerId: string, history: { execute(command: Command): void }): LayerOverwriteResult {
  const engineStore = useEngineStore();
  const layer = resolvedPresetMap(engineStore.savedPresets).get(layerId);
  const lives = layer ? layerLiveEffects(layer, assignedFixtureIds(engineStore.activeLayers, layerId), engineStore.flatFixtures) : [];
  if (!layer?.content || lives.length === 0) return { ok: false, reason: 'inactive' };
  const fixtureIds = [...new Map(lives.flatMap(l => l.fixtureIds).map(id => [String(id), id] as const)).values()];
  const result = abstractSlotState(layer.content.layer, layerCategoriesOf(layer), fixtureIds, engineStore.flatFixtures, engineStore.effects);
  if (!result.ok) return { ok: false, reason: result.reason, category: result.category };
  const command = layerUpdateCommand({
    layerId,
    content: mergeLayerParts(layer.content, result.content),
    slots: layerSlotsOf(layer),
    getSavedPresets: () => engineStore.savedPresets,
    setSavedPresets: (presets) => { engineStore.savedPresets = presets; },
  });
  if (!command) return { ok: false, reason: 'empty' };
  history.execute(command);
  return { ok: true };
}

// ── Unsaved changes per slot ─────────────────────────────────────────────────

/** slotKey → fixture keys with unsaved rows in that slot. */
export type SlotUnsavedIndex = ReadonlyMap<string, ReadonlySet<string>>;

/** One pass over the unsaved rows (read in a computed next to, not inside, the unsaved-changes one). */
export function slotUnsavedIndex(rows: readonly PresetCategory[]): SlotUnsavedIndex {
  const out = new Map<string, Set<string>>();
  for (const row of rows) {
    const key = slotKey({ category: row.type, layer: rowLayer(row) });
    let set = out.get(key);
    if (!set) out.set(key, (set = new Set()));
    for (const id of row.fixtureIds) set.add(String(id));
  }
  return out;
}

/** True when `slot` has unsaved changes on any of `fixtureIds`. */
export function slotHasUnsaved(index: SlotUnsavedIndex, slot: LayerSlot, fixtureIds: readonly LayerFixtureId[]): boolean {
  const set = index.get(slotKey(slot));
  if (!set || set.size === 0) return false;
  return fixtureIds.some(id => set.has(String(id)));
}

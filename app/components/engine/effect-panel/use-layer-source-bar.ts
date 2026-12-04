/**
 * Change bar of the effect panel (preset-layers plan phase 4, UX wireframe
 * "Änderungsleiste im Effect Panel"): which layer supplies the edited slot
 * (layer kind of the tab + category, on the edited fixtures) and whether the
 * programmer changed it, plus the bar's actions.
 *
 * States (`sourceBarKind`):
 * - `none`    no layer supplies the slot → the bar is not rendered;
 * - `linked`  a layer supplies it, nothing changed → mark + name + link icon;
 * - `changed` the unsaved changes hold rows of the slot → "changed" + menu
 *   (Update, Save as variant, Save as new layer, Discard).
 *
 * The supplying layer may be a layer variant: it is read resolved (its
 * patch over the base), "Update" writes its patch, and "Save as variant"
 * makes a new variant of its root layer.
 *
 * Step gradients count (`stepGradients: true`, as in the presets panel's
 * unsaved list): a gradient edit shows as a change, and Update / Save
 * carry the gradient instead of its per-fixture baked values (which would
 * be refused as `values-differ`).
 *
 * Performance (plan §10): `activeSlotSource` (E, memoized) runs in a
 * computed. The unsaved rows of the slot are computed only while a layer
 * supplies the slot, for the edited fixtures only, and are invalidated by the
 * history version / effect list (as the presets panel's unsaved list), not
 * by channel writes. `abstractLayer` (via `abstractSlotState`, shared with
 * the overwrite of a layer entry) runs on click, or in `updateCheck`, which
 * the bar reads only while its menu is open.
 */
import { computed, ref, type Ref } from 'vue';
import type { Command } from '~/components/engine/composables/use-history';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { ChannelCategoryKey } from '~/utils/engine/channel-categories';
import type { Effect, EffectLayer } from '~/utils/effects/types';
import type { Preset, PresetCategory } from '~/utils/engine/preset-types';
import type { AbstractLayerResult, LayerFixtureId, LayerSlot } from '~/utils/layers/types';
import { presetTypeOfEffectCategory } from '~/utils/layers/category-channels';
import { resolvedPresetMap } from '~/utils/layers/resolve';
import { mergeLayerParts } from '~/utils/layers/parts';
import { extractCategories } from '~/components/engine/composables/preset-diff';
import { rowInSlot } from '~/components/engine/composables/preset-slots';
import { activeSlotSource } from '~/components/engine/composables/layer-slot-state';
import { layerUsageCounts } from '~/components/engine/composables/preset-layer-links';
import { setLayerAssignment } from '~/components/engine/composables/layer-activation';
import { abstractSlotState, layerUpdateCommand } from '~/components/engine/composables/layer-overwrite';
import { buildLayerPreset, createLayerVariant, saveLayerPresetCommand, takenLayerNames } from '../presets/layer-preset-factory';
import { refreshActiveSlot, slotPart } from '../presets/active-slot-refresh';
import { VALUES_DIFFER_REASON } from '../presets/use-layer-save';

// ── State machine ────────────────────────────────────────────────────────────

/** What the bar shows. */
export type SourceBarKind = 'none' | 'linked' | 'changed';

/**
 * Bar state from the supplying layer (null = none or unknown id) and the
 * number of unsaved rows in its slot on the edited fixtures.
 */
export function sourceBarKind(layer: Preset | null, changedRows: number): SourceBarKind {
  if (!layer) return 'none';
  return changedRows > 0 ? 'changed' : 'linked';
}

/** Extract options of the bar: step gradients are part of a values slot. */
const GRADIENTS = { stepGradients: true } as const;

/** Why "Update" / "Save as …" is refused (tooltip), from an `abstractLayer` result. */
export function abstractRefusal(result: AbstractLayerResult): string | null {
  if (result.ok) return null;
  return result.reason === 'values-differ' ? VALUES_DIFFER_REASON : 'Nothing in this slot to save';
}

// ── Composable ───────────────────────────────────────────────────────────────

/** Dependencies (injected so the bar is testable without the stores). */
export interface LayerSourceBarDeps {
  /** Fixtures edited in the properties panel. */
  fixtures: () => readonly Fixture[];
  /** Category tab of the properties panel. */
  category: () => ChannelCategoryKey;
  /** Layer tab of the effect panel. */
  layer: () => EffectLayer;
  savedPresets: Ref<Preset[]>;
  /** All fixtures of the project (`flatFixtures`). */
  allFixtures: () => readonly Fixture[];
  /** The project's effect list. */
  effects: () => readonly Effect[];
  /** Active composite (`getActivePresetResolved`). */
  composite: () => Preset | null;
  /** History version (re-evaluates the unsaved rows on undo / redo / edits). */
  version: () => number;
  history: { execute(command: Command): void };
}

/** State and actions of the change bar. */
export function useLayerSourceBar(deps: LayerSourceBarDeps) {
  /** Bumped after actions that change channels without a history step (discard). */
  const tick = ref(0);

  /** Slot edited by the tab: layer kind + the category's preset row type. */
  const slot = computed<LayerSlot>(() => ({ layer: deps.layer(), category: presetTypeOfEffectCategory(deps.category()) }));

  /** Ids of the edited fixtures. */
  const fixtureIds = computed<LayerFixtureId[]>(() => deps.fixtures().map(f => f.id));

  /** Layer preset id that supplies the slot on all edited fixtures (E, memoized). */
  const sourceId = computed(() => (fixtureIds.value.length > 0 ? activeSlotSource(slot.value, fixtureIds.value) : null));

  /** The supplying layer or variant with its content resolved (null when none or unknown). */
  const source = computed(() => {
    const id = sourceId.value;
    return id ? resolvedPresetMap(deps.savedPresets.value).get(id) ?? null : null;
  });

  /** Unsaved rows of the slot on the edited fixtures; empty (and free) without a source. */
  const changedRows = computed<PresetCategory[]>(() => {
    if (!source.value) return [];
    deps.version();
    void tick.value;
    const rows = extractCategories([...deps.fixtures()], deps.effects(), deps.composite(), undefined, GRADIENTS);
    return rows.filter(r => rowInSlot(r, slot.value));
  });

  /** none | linked | changed. */
  const kind = computed(() => sourceBarKind(source.value, changedRows.value.length));

  /** Presets that reference the supplying layer (E's memoized map). */
  const usage = computed(() => {
    const id = sourceId.value;
    return id ? layerUsageCounts(deps.savedPresets.value).get(id) ?? 0 : 0;
  });

  // ── Content of the edited slot (click / open menu only) ──────────────────

  /**
   * Fixtures the supplying layer covers next to the edited ones: the slot's
   * rows of the composite touching them (a layer on 12 fixtures, 2 edited →
   * all 12), so the new content is built over the whole set.
   */
  function slotFixtureIds(): LayerFixtureId[] {
    const part = slotPart(deps.composite(), { slot: slot.value, fixtureIds: fixtureIds.value });
    const ids = new Map<string, LayerFixtureId>();
    for (const id of fixtureIds.value) ids.set(String(id), id);
    for (const row of part?.categories ?? []) for (const id of row.fixtureIds) ids.set(String(id), id);
    return [...ids.values()];
  }

  /**
   * `abstractLayer` over the full current state of the slot (a snapshot, not
   * the diff: the diff only names the changed channels).
   */
  function abstractEdited(): AbstractLayerResult {
    // Only the edited category: the layer's other parts stay as stored.
    return abstractSlotState(slot.value.layer, [slot.value.category], slotFixtureIds(), deps.allFixtures(), deps.effects());
  }

  /** Refusal reason of the save actions (null = allowed); read only while the menu is open. */
  const updateCheck = computed(() => {
    deps.version();
    return abstractRefusal(abstractEdited());
  });

  // ── Actions ──────────────────────────────────────────────────────────────

  /**
   * "Update '<name>'": writes the edited category into the layer's parts
   * (`mergeLayerParts`; a variant: its patch); every preset using it
   * follows. Same command as a layer entry's overwrite
   * (`layerUpdateCommand`); it re-applies the slot at once, since the layer
   * supplies it right now.
   */
  function update(): boolean {
    const layer = source.value;
    if (!layer?.content) return false;
    const result = abstractEdited();
    if (!result.ok) return false;
    const command = layerUpdateCommand({
      layerId: layer.id,
      content: mergeLayerParts(layer.content, result.content),
      slots: [slot.value],
      getSavedPresets: () => deps.savedPresets.value,
      setSavedPresets: (presets: Preset[]) => { deps.savedPresets.value = presets; },
    });
    if (!command) return false;
    deps.history.execute(command);
    return true;
  }

  /**
   * "Save as variant": the supplying layer with the edited category merged
   * in, as a new variant of its root ("Variant n"), assigned to the edited
   * fixtures.
   */
  function saveVariant(): Preset | null {
    const layer = source.value;
    if (!layer?.content) return null;
    const result = abstractEdited();
    if (!result.ok) return null;
    const variant = createLayerVariant(layer, mergeLayerParts(layer.content, result.content), deps.savedPresets.value);
    if (!variant) return null;
    deps.history.execute(saveLayerPresetCommand(variant, deps.savedPresets));
    setLayerAssignment(variant.id, result.fixtureIds);
    return variant;
  }

  /** "Save as new layer": the edited category alone as a new layer, assigned to its fixtures. */
  function saveNew(): Preset | null {
    if (!source.value) return null;
    const result = abstractEdited();
    if (!result.ok) return null;
    const l = slot.value.layer;
    const preset = buildLayerPreset(l, result.content, takenLayerNames(deps.savedPresets.value, l));
    deps.history.execute(saveLayerPresetCommand(preset, deps.savedPresets));
    setLayerAssignment(preset.id, result.fixtureIds);
    return preset;
  }

  /**
   * "Discard changes": the slot goes back to what the layer puts there on
   * the edited fixtures. `setLayerAssignment` would be a no-op here (the
   * assignment is unchanged), so the composite's rows of the slot are
   * re-applied directly — the same stop / apply steps as an activation.
   */
  function discard() {
    if (!source.value) return;
    refreshActiveSlot({ slot: slot.value, fixtureIds: fixtureIds.value });
    tick.value++;
  }

  return { slot, sourceId, source, changedRows, kind, usage, updateCheck, update, saveVariant, saveNew, discard };
}

/** Return type of `useLayerSourceBar`. */
export type LayerSourceBar = ReturnType<typeof useLayerSourceBar>;

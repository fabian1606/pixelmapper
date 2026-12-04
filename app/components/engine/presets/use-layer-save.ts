/**
 * Saving layers (preset-layers plan §4.2): the save icon of a Layers
 * section. (Layer variants are made by `use-layer-edit.ts`.)
 *
 * The icon of a kind shows when
 * (a) the unsaved changes hold rows of that kind, or
 * (b) the active composite runs content of that kind that does not come
 *     from a layer (rows without `layer`: a preset's own rows) — whatever
 *     runs can be saved as a layer, unless it already is the active layer.
 * A click saves the FULL current state of that kind (not only the diff),
 * restricted to the selection when there is one. When everything saved
 * runs unchanged from the active preset's own rows, the preset links the
 * new layer (`source` rows, `layer-preset-link.ts`) instead of the layer
 * being assigned.
 *
 * Performance (plan §10): the unsaved changes are one computed that re-runs
 * on every channel write. This composable only reads its result:
 * - `unsavedByLayer` is one linear pass over the rows (+ the selection);
 *   the per-section flags come from it.
 * - `runningLayers` is one pass over the composite's rows; it depends on the
 *   (memoized) composite only, not on channel writes.
 * - `abstractLayer` runs on click, and for the Values section in
 *   `stepsResults`, a computed over the unsaved Values rows only (case (a)).
 *   It is read only by the Layers side, so it does not run while the
 *   Presets side shows.
 */
import { computed, type Ref } from 'vue';
import type { Command } from '~/components/engine/composables/use-history';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { SceneNode } from '~/utils/engine/core/group';
import type { Effect, EffectLayer } from '~/utils/effects/types';
import type { Preset, PresetCategory, PresetCategoryType } from '~/utils/engine/preset-types';
import type { AbstractLayerResult, LayerFixtureId } from '~/utils/layers/types';
import { abstractLayer } from '~/utils/layers/abstract';
import { setLayerAssignment } from '~/components/engine/composables/layer-activation';
import { extractCategories } from '~/components/engine/composables/preset-diff';
import { notify } from '~/composables/use-notifications';
import { layerSaveGroups } from '~/utils/layers/save-groups';
import { NOTHING_TO_SAVE_REASON, reportLayerRefusal, VALUES_DIFFER_REASON } from './layer-refusal';
import { presetLinkCommand, presetLinkPlan, type PresetLinkSlot } from './layer-preset-link';
import { createBatchCommand } from '~/components/engine/commands/composite-command';
import { buildLayerPreset, saveLayerPresetCommand, takenLayerNames } from './layer-preset-factory';
import { byCategory, groupUnsavedByLayer, runningOwnLayers } from './layer-save-rows';
import { LAYER_LABELS } from './layer-icons';

// ── Types ────────────────────────────────────────────────────────────────────

/** Tooltip of a Values save icon while the source fixtures disagree (plan L7); re-exported for existing importers. */
export { VALUES_DIFFER_REASON };

/** Dependencies (injected so the logic is testable without the store). */
export interface LayerSaveDeps {
  /** The panel's one unsaved-changes computed (`getUnsavedChanges`). */
  unsavedChanges: Readonly<Ref<readonly PresetCategory[]>>;
  /** All fixtures of the project (for `abstractLayer`). */
  fixtures: () => readonly Fixture[];
  /** Ids of the selected fixtures (empty = no selection). */
  selectedFixtureIds: () => ReadonlySet<LayerFixtureId>;
  savedPresets: Ref<Preset[]>;
  history: { execute(command: Command): void };
  /** Active composite (`getActivePresetResolved`, memoized): what runs right now. */
  composite: () => Preset | null;
  /**
   * Whether a composite row is supplied by a layer (assignment or `source`
   * row). The panel asks the slot-source index, so an inline copy left by
   * "Unlink" counts as the preset's own; default: the row carries `layer`.
   */
  rowFromLayer?: (row: PresetCategory) => boolean;
  /** The project's effect list (full-state capture on click). */
  effects: () => readonly Effect[];
  /** Scene nodes (row labels of the capture); optional. */
  nodes?: () => SceneNode[] | undefined;
  /** Active preset id: content saved unchanged from it links the preset to the new layer (`layer-preset-link.ts`). */
  selectedPresetId?: () => string | null;
}

/** State of a section's `+`. */
export interface LayerAddState {
  enabled: boolean;
  /** Tooltip: what `+` does, or why it is disabled. */
  reason: string;
}

/** Result of `abstractLayer` for one save group (the categories of one new layer). */
interface GroupResult {
  categories: PresetCategoryType[];
  result: AbstractLayerResult;
}

// Pure row helpers live in `layer-save-rows.ts`; re-exported for callers and tests.
export { groupUnsavedByLayer, runningOwnLayers } from './layer-save-rows';

/** Extract options of the capture: step gradients are part of a values layer. */
const GRADIENTS = { stepGradients: true } as const;

/** Title of the warnings of a refused save. */
const SAVE_REFUSED = 'Could not save the layer';

// ── Composable ───────────────────────────────────────────────────────────────

/** Layer saving for the presets panel. */
export function useLayerSave(deps: LayerSaveDeps) {
  /** Unsaved rows per layer (selection-restricted); one pass per unsaved-changes update. */
  const unsavedByLayer = computed(() =>
    groupUnsavedByLayer(deps.unsavedChanges.value, deps.selectedFixtureIds()),
  );

  /** Per-layer "has unsaved rows" flags (derived, no extra pass). */
  const unsavedLayers = computed<Record<EffectLayer, boolean>>(() => {
    const by = unsavedByLayer.value;
    return { steps: by.steps.length > 0, motion: by.motion.length > 0, texture: by.texture.length > 0 };
  });

  /** Kinds the composite runs from its own rows (case (b)); depends on the composite only. */
  const runningLayers = computed(() => runningOwnLayers(deps.composite(), deps.rowFromLayer));

  /**
   * Runs `abstractLayer` once per save group of `layer`'s rows
   * (`layerSaveGroups`: one layer over every category of the kind). A group
   * of one category passes it.
   */
  function abstractRows(layer: EffectLayer, rows: readonly PresetCategory[]): GroupResult[] {
    const fixtures = deps.fixtures();
    const byCat = byCategory(rows);
    return layerSaveGroups(layer, [...byCat.keys()]).map((categories) => {
      const groupRows = categories.flatMap(c => byCat.get(c) ?? []);
      const result = abstractLayer({ layer, rows: groupRows, fixtures, ...(categories.length === 1 ? { category: categories[0] } : {}) });
      return { categories, result };
    });
  }

  /** Values results for the `+` state (only evaluated while the Layers side reads it). */
  const stepsResults = computed(() => {
    const rows = unsavedByLayer.value.steps;
    return rows.length > 0 ? abstractRows('steps', rows) : [];
  });

  /** `+` state of one section: (a) unsaved rows of the kind, or (b) running own content of it. */
  function addState(layer: EffectLayer): LayerAddState {
    const label = LAYER_LABELS[layer];
    const running = runningLayers.value[layer];
    if (!unsavedLayers.value[layer] && !running) {
      return { enabled: false, reason: `No ${label.toLowerCase()} running to save as a layer` };
    }
    // Case (a) only: unsaved values that differ between fixtures cannot be a layer (L7).
    if (!running && layer === 'steps' && stepsResults.value.some(r => !r.result.ok && r.result.reason === 'values-differ')) {
      return { enabled: false, reason: VALUES_DIFFER_REASON };
    }
    return { enabled: true, reason: `Save the current ${label.toLowerCase()} as a layer` };
  }

  /**
   * Full current state of `layer` (every programmed channel and effect, not
   * only the diff), restricted to the selection when there is one.
   */
  function currentRows(layer: EffectLayer): PresetCategory[] {
    const rows = extractCategories([...deps.fixtures()], deps.effects(), null, deps.nodes?.(), GRADIENTS);
    return groupUnsavedByLayer(rows, deps.selectedFixtureIds())[layer];
  }

  /** Names of the saved layers of one kind (collision check for naming). */
  function takenNames(layer: EffectLayer): string[] {
    return takenLayerNames(deps.savedPresets.value, layer);
  }

  /** The active preset as stored (owner of `source` rows), or null. */
  function activePreset(): Preset | null {
    const id = deps.selectedPresetId?.() ?? null;
    return id ? deps.savedPresets.value.find(p => p.id === id) ?? null : null;
  }

  /**
   * Saves presets as one undo step. An entry with a link plan makes the
   * active preset reference it (no assignment); every other entry is
   * assigned to its source fixtures.
   */
  function commitAndAssign(entries: { preset: Preset; fixtureIds: LayerFixtureId[]; link: PresetLinkSlot[] | null }[]) {
    const owner = activePreset();
    const commands = entries.map(e => (owner && e.link
      ? presetLinkCommand({
          owner, layer: e.preset, plan: e.link, savedPresets: deps.savedPresets,
          fixtures: deps.fixtures(), selectedPresetId: () => deps.selectedPresetId?.() ?? null,
        })
      : saveLayerPresetCommand(e.preset, deps.savedPresets)));
    deps.history.execute(commands.length === 1 ? commands[0]! : createBatchCommand(commands, 'Save Layers'));
    // Assigning makes the unsaved rows disappear and shows the layer as active.
    for (const e of entries) if (!(owner && e.link)) setLayerAssignment(e.preset.id, e.fixtureIds);
  }

  /**
   * Save icon of a section: the full current state of `layer`
   * (selection-restricted) as a new layer over every running category of
   * the kind (`layerSaveGroups`). A group
   * whose values differ between fixtures (L7) is skipped with a warning
   * naming the category; nothing saved warns too. Returns the created
   * presets.
   */
  function saveLayer(layer: EffectLayer): Preset[] {
    const rows = currentRows(layer);
    if (rows.length === 0) return [];
    const results = abstractRows(layer, rows);
    let differs = false;
    for (const { categories, result } of results) {
      if (result.ok || result.reason !== 'values-differ') continue;
      differs = true;
      reportLayerRefusal('values-differ', SAVE_REFUSED, result.category ?? categories[0]);
    }
    const taken = takenNames(layer);
    const composite = activePreset() ? deps.composite() : null;
    const entries: { preset: Preset; fixtureIds: LayerFixtureId[]; link: PresetLinkSlot[] | null }[] = [];
    for (const { result } of results) {
      if (!result.ok) continue;
      const preset = buildLayerPreset(layer, result.content, taken);
      taken.push(preset.name);
      // Unchanged from the active preset's own rows → the preset links it.
      const link = composite ? presetLinkPlan({ content: result.content, rows, composite, unsaved: deps.unsavedChanges.value, fromLayer: deps.rowFromLayer }) : null;
      entries.push({ preset, fixtureIds: result.fixtureIds, link });
    }
    if (entries.length === 0) {
      if (!differs) notify({ variant: 'warning', title: SAVE_REFUSED, description: NOTHING_TO_SAVE_REASON });
      return [];
    }
    commitAndAssign(entries);
    return entries.map(e => e.preset);
  }

  return {
    unsavedByLayer,
    unsavedLayers,
    runningLayers,
    stepsResults,
    addState,
    saveLayer,
  };
}

/** Return type of `useLayerSave`. */
export type LayerSave = ReturnType<typeof useLayerSave>;

/**
 * Preset actions of the presets panel (moved out of `PresetsSidebar.vue`):
 * save, save selection, overwrite, save variant, type, colour, delete and
 * the context menu. Every mutation goes through the command history.
 */
import { nextTick, type Ref } from 'vue';
import { Trash2 } from 'lucide-vue-next';
import type { Command } from '~/components/engine/composables/use-history';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { SceneNode } from '~/utils/engine/core/group';
import type { Effect } from '~/utils/effects/types';
import type { OverwriteTarget, Preset, PresetCategory, PresetType } from '~/utils/engine/preset-types';
import type { LayerAssignment } from '~/utils/layers/types';
import { extractCategories } from '~/components/engine/composables/use-presets';
import { linkUnchangedLayerSlots } from '~/components/engine/composables/preset-layer-links';
import { resolvePreset } from '~/components/engine/composables/preset-resolve';
import { toggleActivePreset } from '~/components/engine/composables/preset-activation';
import { SavePresetCommand, DeletePresetCommand, OverwritePresetCommand } from '~/components/engine/commands/preset-commands';
import { UpdatePresetMetadataCommand } from '~/components/engine/commands/update-preset-metadata-command';
import type { SerializableCommand } from '~/components/engine/commands/serializable-command';
import { newPrefixedId } from '~/utils/ids';
import type { ContextMenuItemOption } from '~/composables/useGlobalContextMenu';
import type { PresetRename } from './use-preset-rename';
import { linkCandidates } from './link-candidates';
import { variantCategories } from './variant-capture';
import { assignmentsAfterSave, withAssignmentsAfter } from '~/components/engine/composables/preset-absorb-layers';

/** Dependencies of the preset actions. */
export interface PresetActionDeps {
  fixtures: () => Fixture[];
  nodes: () => SceneNode[] | undefined;
  effects: () => readonly Effect[];
  /** Active layer assignments (unchanged slots are saved as `source` rows). */
  activeLayers: () => readonly LayerAssignment[];
  savedPresets: Ref<Preset[]>;
  selectedPresetId: Ref<string | null>;
  history: { execute(command: Command): void };
  rename: PresetRename;
  /**
   * True while the active preset can be saved: unsaved changes, or layers
   * on top that change its look (`presetDiffersByLayers`).
   */
  hasUnsaved: () => boolean;
  /** Replaces the active assignments (default: `setActiveLayers`; injected in tests). */
  setActiveLayers?: (next: readonly LayerAssignment[]) => void;
  getVariants: (baseId: string) => Preset[];
  /** Accordion entry that is open (single-open). */
  openPreset: Ref<string | undefined>;
}

/** Preset actions bound to the panel state. */
export function usePresetActions(deps: PresetActionDeps) {
  /** Setter of the saved preset list for commands. */
  const setPresets = (presets: Preset[]) => { deps.savedPresets.value = presets; };

  /**
   * Captures the full rows of a preset: snapshot of `fixtures`, then slots
   * still exactly as a layer put them become `source` rows (B's
   * `linkUnchangedLayerSlots`, plan §4.1). Candidates are the active layer
   * assignments and the links of the active preset (`linkCandidates`), so
   * overwriting a preset keeps its links. Single call site of the full
   * capture (Save Preset, Save selection, Overwrite of a base preset).
   */
  function capturePresetCategories(fixtures: Fixture[]): PresetCategory[] {
    const rows = extractCategories(fixtures, deps.effects(), null, deps.nodes());
    const presets = deps.savedPresets.value;
    const activeId = deps.selectedPresetId.value;
    const active = activeId ? presets.find(p => p.id === activeId) ?? null : null;
    return linkUnchangedLayerSlots(rows, linkCandidates(active, deps.activeLayers(), presets), presets, fixtures);
  }

  /**
   * Executes a preset command that saves `preset` with `categories`, plus
   * the assignments that end because the saved preset now supplies their
   * slots itself (one undo step; nothing changes without assignments).
   */
  function executeAbsorbing(command: SerializableCommand, preset: Preset, categories: PresetCategory[]) {
    const before = deps.activeLayers();
    const after = assignmentsAfterSave(preset, categories, before, deps.savedPresets.value, deps.fixtures());
    deps.history.execute(after === before ? command : withAssignmentsAfter(command, before, after, deps.setActiveLayers));
  }

  /**
   * Saves a new preset (selected afterwards) and starts its rename. Layer
   * assignments the new preset links (`source` rows) end in the same undo
   * step: the preset supplies those layers itself from now on, also when
   * only layers were running and no preset was active.
   */
  function commitNewPreset(preset: Preset) {
    const command = new SavePresetCommand(
      preset,
      () => deps.savedPresets.value,
      setPresets,
      () => deps.selectedPresetId.value,
      (id) => { deps.selectedPresetId.value = id; },
    );
    executeAbsorbing(command, preset, preset.categories);
    nextTick(() => deps.rename.startRename(preset));
  }

  /** Variant rows against `resolvedBase`: the diff, unchanged layer slots linked (`variant-capture.ts`). */
  function captureVariantCategories(resolvedBase: Preset): PresetCategory[] {
    return variantCategories({
      fixtures: deps.fixtures(),
      effects: deps.effects(),
      nodes: deps.nodes(),
      resolvedBase,
      activeLayers: deps.activeLayers(),
      allPresets: deps.savedPresets.value,
    });
  }

  /** New preset from the given fixtures (full snapshot); no-op without fixtures. */
  function savePresetOf(fixtures: Fixture[]) {
    if (fixtures.length === 0) return;
    commitNewPreset({
      id: newPrefixedId('preset'), // UUID (ADR 0004 D6)
      name: `Preset ${deps.savedPresets.value.length + 1}`,
      createdAt: new Date().toISOString(),
      categories: capturePresetCategories(fixtures),
    });
  }

  /** "Save Preset": everything currently programmed. */
  function quickSave() {
    savePresetOf(deps.fixtures());
  }

  /**
   * "Save selection (n)" and the workspace context menu's "Create Preset
   * from Selection": a preset of the selected fixtures only. A fixture
   * counts as selected when it or a group it belongs to is selected.
   */
  function createPresetFromSelection(selectedFixtures: Fixture[]) {
    savePresetOf(selectedFixtures);
  }

  /**
   * Overwrites `preset` with the current state. Variants diff against their
   * resolved base (as before) with unchanged layer slots linked; a base
   * preset is a full capture that links its unchanged layer slots (its own
   * links and the active assignments) as `source` rows. Assignments whose
   * slots the preset now supplies end in the same undo step, so the output
   * stays the same.
   */
  function handleOverwrite(preset: Preset) {
    let diffBase: Preset | null = null;
    if (preset.basePresetId) {
      const rawBase = deps.savedPresets.value.find(p => p.id === preset.basePresetId);
      if (rawBase) diffBase = resolvePreset(rawBase, deps.savedPresets.value);
    }
    const newCats = diffBase ? captureVariantCategories(diffBase) : capturePresetCategories(deps.fixtures());
    const command = new OverwritePresetCommand(
      preset.id, preset.name, preset.categories, newCats, () => deps.savedPresets.value, setPresets,
    );
    executeAbsorbing(command, preset, newCats);
  }

  /** Overwrites the active preset (shortcut `design.overwritePreset`). */
  function overwriteActivePreset() {
    if (!deps.selectedPresetId.value || !deps.hasUnsaved()) return;
    const preset = deps.savedPresets.value.find(p => p.id === deps.selectedPresetId.value);
    if (preset) handleOverwrite(preset);
  }

  /**
   * New variant of `basePreset` from the difference to it; layer slots that
   * run unchanged from an assignment are linked, and those assignments end
   * (the variant, selected afterwards, supplies them). One undo step.
   */
  function quickSaveVariant(basePreset: Preset) {
    if (basePreset.type === 'overwrite') return;
    const baseId = basePreset.basePresetId || basePreset.id;
    const resolvedBase = resolvePreset(basePreset, deps.savedPresets.value);
    const categories = captureVariantCategories(resolvedBase);
    const variant: Preset = {
      id: newPrefixedId('preset'), // UUID (ADR 0004 D6)
      name: `Variant ${deps.getVariants(baseId).length + 1}`,
      basePresetId: baseId,
      type: 'normal',
      createdAt: new Date().toISOString(),
      categories,
    };
    const command = new SavePresetCommand(
      variant,
      () => deps.savedPresets.value,
      setPresets,
      () => deps.selectedPresetId.value,
      (id) => { deps.selectedPresetId.value = id; },
    );
    executeAbsorbing(command, variant, categories);
    nextTick(() => deps.rename.startRename(variant));
  }

  /** True when `preset` may become an overwrite preset (no variants). */
  function canOverwrite(preset: Preset) {
    return deps.getVariants(preset.id).length === 0;
  }

  /** Changes the preset type (overwrite clears the colour override). */
  function setPresetType(preset: Preset, type: PresetType, target?: OverwriteTarget) {
    // An overwrite preset can't have variants — block the switch if any exist.
    if (type === 'overwrite' && !canOverwrite(preset)) return;
    deps.history.execute(new UpdatePresetMetadataCommand(
      preset.id,
      { type: preset.type, overwriteTarget: preset.overwriteTarget ?? null, color: preset.color ?? null },
      { type, overwriteTarget: target ?? null, color: type === 'overwrite' ? null : preset.color ?? null },
      () => deps.savedPresets.value,
      setPresets,
    ));
  }

  /** Sets the manual colour override. */
  function setPresetColor(preset: Preset, newColor: string) {
    const before = preset.color ?? null;
    const after = newColor || null;
    if (before === after) return;
    deps.history.execute(new UpdatePresetMetadataCommand(
      preset.id, { color: before }, { color: after }, () => deps.savedPresets.value, setPresets,
    ));
  }

  /** Deletes a preset or variant. */
  function deletePreset(preset: Preset) {
    deps.history.execute(new DeletePresetCommand(
      preset,
      () => deps.savedPresets.value,
      setPresets,
      () => deps.selectedPresetId.value,
      (id) => { deps.selectedPresetId.value = id; },
    ));
  }

  /** Play / stop; activating opens the preset's accordion entry. */
  function togglePresetApply(preset: Preset) {
    const willActivate = deps.selectedPresetId.value !== preset.id;
    toggleActivePreset(preset.id);
    if (willActivate) deps.openPreset.value = preset.basePresetId || preset.id;
  }

  /** Context-menu entries of a preset row. */
  function presetMenuOptions(preset: Preset): ContextMenuItemOption[] {
    const isSelected = deps.selectedPresetId.value === preset.id;
    return [
      { label: isSelected ? 'Stop' : 'Play', variant: isSelected ? 'destructive' : 'default', action: () => togglePresetApply(preset) },
      { isSeparator: true },
      { label: 'Rename', action: () => deps.rename.startRename(preset) },
      { isSeparator: true },
      { label: preset.basePresetId ? 'Delete Variant' : 'Delete Preset', icon: Trash2, variant: 'destructive', action: () => deletePreset(preset) },
    ];
  }

  return {
    quickSave,
    createPresetFromSelection,
    handleOverwrite,
    overwriteActivePreset,
    quickSaveVariant,
    canOverwrite,
    setPresetType,
    setPresetColor,
    deletePreset,
    togglePresetApply,
    presetMenuOptions,
  };
}

/** Return type of `usePresetActions`. */
export type PresetActions = ReturnType<typeof usePresetActions>;

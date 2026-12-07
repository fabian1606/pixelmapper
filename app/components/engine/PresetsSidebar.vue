<script setup lang="ts">
/**
 * Presets panel (design mode, preset-layers plan §5): "Unsaved changes" on
 * top, then the `Presets | Layers` switch with the side's list. On the
 * Presets side "Create Preset" sits right after the list, as it always did,
 * with "Save selection as preset (n)" next to it while fixtures are selected. The
 * panel header itself is rendered by `FixtureSidebar`.
 *
 * This component owns the shared state (one unsaved-changes computed, the
 * selection, rename, accordion) and provides it to the list components in
 * `./presets/` via `PRESET_PANEL_CONTEXT`. Logic lives in the composables
 * there (`use-preset-actions`, `use-layer-save`, `use-preset-lists`, …).
 */
import { ref, computed, watch, provide, nextTick } from 'vue';
import { storeToRefs } from 'pinia';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { SceneNode } from '~/utils/engine/core/group';
import type { Preset, PresetCategory } from '~/utils/engine/preset-types';
import { useEngineStore } from '~/stores/engine-store';
import { useEffectEditorStore } from '~/stores/effect-editor-store';
import { usePresets } from '~/components/engine/composables/use-presets';
import { isEffectCategory } from '~/components/engine/composables/preset-effects';
import { setActivePreset } from '~/components/engine/composables/preset-activation';
import { presetDiffersByLayers } from '~/components/engine/composables/preset-absorb-layers';
import { useHistory } from '~/components/engine/composables/use-history';
import { notify } from '~/composables/use-notifications';
import { useShortcuts } from '~/components/engine/composables/use-shortcuts';
import { useGlobalContextMenu } from '~/composables/useGlobalContextMenu';
import { useScopeSnapshot } from '~/composables/extensions/use-scope';
import { shortcutLabel } from '~/composables/use-shortcut-bindings';
import { presetView } from '~/utils/extensions/scope-views';
import { isCoveredBySelection } from '~/utils/engine/scene-tree';
import { CATEGORY_TYPE_TO_TAB } from './presets/preset-rows';
import { usePresetRename } from './presets/use-preset-rename';
import { usePresetLists } from './presets/use-preset-lists';
import { usePresetActions } from './presets/use-preset-actions';
import { useLayerSave } from './presets/use-layer-save';
import { useLayerActions } from './presets/use-layer-actions';
import { usePanelSide } from './presets/use-panel-side';
import { activeSlotSource } from '~/components/engine/composables/layer-slot-state';
import { useSlotMenu } from './presets/use-slot-menu';
import { useLayerJump } from './presets/use-layer-jump';
import { useLayersSide } from './presets/use-layers-side';
import { PRESET_PANEL_CONTEXT } from './presets/preset-panel-context';
import PmPanel from '~/components/primitives/PmPanel.vue';
import UnsavedChangesList from './presets/UnsavedChangesList.vue';
import PanelSideSwitch from './presets/PanelSideSwitch.vue';
import PresetList from './presets/PresetList.vue';
import LayersList from './presets/LayersList.vue';
import { Button } from '@/components/ui/button';
import { Save } from 'lucide-vue-next';

// ── Props & emits ────────────────────────────────────────────────────────────

const props = withDefaults(defineProps<{
  fixtures: Fixture[];
  nodes?: SceneNode[];
  /**
   * False while the panel is hidden (its tab is not shown): the template then
   * keeps the last rendered unsaved-changes state instead of diffing every
   * channel after each command for a list nobody sees.
   */
  active?: boolean;
}>(), { active: true });

const emit = defineEmits<{
  /** A row was clicked — selects those fixture IDs. */
  (e: 'selectFixtures', ids: (string | number)[]): void;
  /** A row was clicked — opens that tab in the properties panel. */
  (e: 'openPropertiesTab', tab: string, isModifier?: boolean, effectId?: string): void;
}>();

// ── Store state ──────────────────────────────────────────────────────────────

const { savedPresets, selectedPresetId, getUnsavedChanges, getActivePresetResolved } = usePresets();
const history = useHistory();
const engineStore = useEngineStore();
/** Selection and assigned layers (`activeLayers` is a shallowRef replaced on change). */
const { selectedIds, activeLayers } = storeToRefs(engineStore);

// ── Unsaved changes (the one computed; everything else derives from it) ─────

const unsavedChanges = computed(() => {
  history.version.value; // Re-evaluate on undo/redo
  void engineStore.channelValuesTick; // ... and on every channel value change (plain chaser configs)
  return getUnsavedChanges(props.fixtures, engineStore.effects, props.nodes);
});
const hasUnsaved = computed(() => unsavedChanges.value.length > 0);
/** True while a shortcut runs on the hidden panel: its action needs the live diff. */
const forceLiveDiff = ref(false);
/**
 * What the panel shows and its layer composables read: the live diff while
 * the panel is shown (or a shortcut acts on it), else the last one — a
 * hidden panel diffs nothing after each command.
 */
const shownUnsavedChanges = computed<PresetCategory[]>(prev =>
  (props.active || forceLiveDiff.value ? unsavedChanges.value : (prev ?? [])));

/** Runs `fn` against the live diff, also while the panel is hidden (shortcuts). */
function withLiveDiff<T>(fn: () => T): T {
  forceLiveDiff.value = true;
  try {
    return fn();
  } finally {
    forceLiveDiff.value = false;
  }
}
const shownHasUnsaved = computed(() => shownUnsavedChanges.value.length > 0);
/** `canSaveActive` for the template: from the shown (possibly frozen) diff, so a hidden panel diffs nothing. */
const shownCanSaveActive = computed(() => shownHasUnsaved.value || activeDiffersByLayers.value);

/**
 * True while the active preset can be overwritten / get a variant: unsaved
 * changes, or layers on top of it that change its look (saving then links
 * them, `preset-absorb-layers.ts`). Memoized per presets / assignments /
 * preset; no capture.
 */
const canSaveActive = computed(() => {
  if (hasUnsaved.value) return true;
  return activeDiffersByLayers.value;
});
/** True while layers on top of the active preset change its look. */
const activeDiffersByLayers = computed(() => {
  const id = selectedPresetId.value;
  const active = id ? savedPresets.value.find(p => p.id === id) ?? null : null;
  return presetDiffersByLayers(active, activeLayers.value ?? [], savedPresets.value);
});

// ── Selection ────────────────────────────────────────────────────────────────

/** Selected fixtures: the fixture itself or a group it belongs to is selected. */
const selectedFixtures = computed(() => props.fixtures.filter(f => isCoveredBySelection(f, selectedIds.value)));
/** Ids of the selected fixtures. */
const selectedFixtureIds = computed(() => new Set(selectedFixtures.value.map(f => f.id)));

// ── Composables ──────────────────────────────────────────────────────────────

/** Accordion entry that is open on the Presets side (single-open). */
const openPreset = ref<string | undefined>(undefined);

const rename = usePresetRename({ savedPresets, history });
/** Effect panel state: its current tab decides which layer the "Create Layer" shortcut saves. */
const effectEditor = useEffectEditorStore();
const lists = usePresetLists({ savedPresets, selectedPresetId, activeLayers });
const actions = usePresetActions({
  fixtures: () => props.fixtures,
  nodes: () => props.nodes,
  effects: () => engineStore.effects,
  activeLayers: () => activeLayers.value,
  savedPresets,
  selectedPresetId,
  history,
  rename,
  hasUnsaved: () => canSaveActive.value,
  getVariants: lists.getVariants,
  openPreset,
});
const layerSave = useLayerSave({
  unsavedChanges: shownUnsavedChanges,
  fixtures: () => props.fixtures,
  selectedFixtureIds: () => selectedFixtureIds.value,
  savedPresets,
  history,
  composite: getActivePresetResolved,
  effects: () => engineStore.effects,
  nodes: () => props.nodes,
  selectedPresetId: () => selectedPresetId.value,
  // A row counts as supplied by a layer only while the slot-source index says so:
  // an inline copy left by "Unlink" still carries `layer` but is the preset's own.
  rowFromLayer: row => !!row.layer && activeSlotSource({ layer: row.layer, category: row.type }, row.fixtureIds) !== null,
});
/** Shown side (session-scoped). */
const side = usePanelSide();
/** Linked slot → Layers side (highlight). */
const layerJump = useLayerJump({ side, savedPresets });
const layerActions = useLayerActions({
  savedPresets,
  history,
  rename,
  isActive: id => lists.activeLayerIds.value.has(id),
  usageCount: id => lists.layerUsage.value.get(id) ?? 0,
});
/** Layers side: open entry, overwrite / variants, content-row clicks (`use-layers-side.ts`). */
const { openLayer, layerEdit, onLayerContentClick, overwriteShortcut } = useLayersSide({
  savedPresets,
  activeLayers,
  unsavedChanges: shownUnsavedChanges,
  allFixtures: () => engineStore.flatFixtures,
  effects: () => engineStore.effects,
  history,
  rename,
  lists,
  side,
  layerJump,
  selectFixtures: ids => emit('selectFixtures', ids),
  overwriteActivePreset: () => actions.overwriteActivePreset(),
});
const slotMenu = useSlotMenu({
  savedPresets,
  fixtures: () => props.fixtures,
  selectedPresetId,
  history,
});

// ── Accordion follows the active preset ──────────────────────────────────────

// Activating a preset or variant (also from elsewhere) opens its family.
watch([selectedPresetId, lists.activeBaseId], () => {
  const baseId = lists.activeBaseId.value;
  if (baseId && openPreset.value !== baseId) openPreset.value = baseId;
});

// ── Shortcuts ────────────────────────────────────────────────────────────────

useShortcuts([
  { id: 'design.savePreset', handler: () => withLiveDiff(quickSave) },
  // On the Layers side the open / only edited layer, else the active preset.
  { id: 'design.overwritePreset', handler: () => withLiveDiff(overwriteShortcut) },
  // The layer of the effect panel's current tab (Values / Motion / Texture).
  { id: 'design.saveLayer', handler: () => withLiveDiff(saveLayerOfCurrentTab) },
]);

/**
 * Shortcut "Create Layer" (like "Create Preset" for presets): shows the
 * Layers side, saves what runs in the effect panel's current tab as a layer
 * (same as that section's save icon) and starts its rename with the name
 * selected. When that kind has nothing to save, a toast says so.
 */
function saveLayerOfCurrentTab() {
  const kind = effectEditor.activeTab;
  // Show the Layers side first, so the new entry is mounted when its rename starts.
  side.value = 'layers';
  const state = layerSave.addState(kind);
  if (!state.enabled) {
    notify({ variant: 'warning', title: 'No layer saved', description: state.reason });
    return;
  }
  const first = layerSave.saveLayer(kind)[0];
  if (!first) return;
  // Two ticks: the entry renders first, then its name field takes the focus.
  nextTick(() => nextTick(() => rename.startRename(first)));
}

/**
 * "Create Preset" (button, shortcut, workspace menu). Shows the Presets
 * side first, so the new preset's rename field is visible.
 */
function quickSave() {
  side.value = 'presets';
  actions.quickSave();
}

// ── Row clicks ───────────────────────────────────────────────────────────────

/** Selects a row's fixtures and opens its properties tab (effect rows: Motion). */
function openRow(row: PresetCategory) {
  emit('selectFixtures', row.fixtureIds);
  const effectId = isEffectCategory(row) ? row.effect?.id : undefined;
  emit('openPropertiesTab', CATEGORY_TYPE_TO_TAB[row.type] ?? 'control', isEffectCategory(row), effectId);
}

/**
 * Row of an expanded preset: the preset is activated first, then the row's
 * fixtures are selected and the properties panel opens on its tab. A linked
 * row (`source`) does the same with the fixtures the PRESET stores for that
 * layer (the layer itself knows no fixtures); jumping to the layer is the
 * link icon's job (`PresetSlotRow`).
 */
function onPresetRowClick(row: PresetCategory, preset: Preset) {
  if (selectedPresetId.value !== preset.id) setActivePreset(preset.id);
  if (row.source) {
    emit('selectFixtures', row.fixtureIds);
    // Motion / texture rows open the effect side of the tab; no element is preselected.
    emit('openPropertiesTab', CATEGORY_TYPE_TO_TAB[row.type] ?? 'control', !!row.layer && row.layer !== 'steps');
    return;
  }
  openRow(row);
}

// ── Context menu ─────────────────────────────────────────────────────────────

const { openMenu } = useGlobalContextMenu();
/** Scopes captured when opening an entry's context menu (slot `context-menu/preset:items`). */
const scopeSnapshot = useScopeSnapshot();

/** Opens the menu of a preset or layer entry. */
function openContextMenu(e: MouseEvent, preset: Preset) {
  const options = preset.layer ? layerActions.layerMenuOptions(preset) : actions.presetMenuOptions(preset);
  openMenu(e, options, { id: 'preset', scopes: { ...scopeSnapshot.value, preset: presetView(preset) } });
}

provide(PRESET_PANEL_CONTEXT, {
  selectedPresetId,
  hasUnsaved: shownHasUnsaved,
  canSaveActive: shownCanSaveActive,
  openPreset,
  openLayer,
  rename,
  actions,
  layerActions,
  lists,
  layerSave,
  layerEdit,
  slotMenu,
  layerJump,
  openContextMenu,
  onPresetRowClick,
  onLayerContentClick,
});

// ── Header count ─────────────────────────────────────────────────────────────

/** Count shown next to the switch: entries of the shown side. */
const sideCount = computed(() => side.value === 'layers' ? lists.layerCount.value : lists.presetCount.value);

// ── Public API (FixtureSidebar / ProjectEditor) ──────────────────────────────

/** Workspace context menu "Create Preset from Selection". */
function createPresetFromSelection(ids: Set<string | number>) {
  side.value = 'presets';
  actions.createPresetFromSelection(props.fixtures.filter(f => isCoveredBySelection(f, ids)));
}

/** "Save selection as preset (n)" next to "Create Preset": same path as the context menu. */
function saveSelection() {
  createPresetFromSelection(selectedIds.value);
}

defineExpose({
  quickSave,
  quickSaveVariant: actions.quickSaveVariant,
  overwriteActivePreset: actions.overwriteActivePreset,
  createPresetFromSelection,
  hasUnsaved,
  selectedPresetId,
  basePresets: lists.basePresets,
  getVariants: lists.getVariants,
  activeBaseId: lists.activeBaseId,
});
</script>

<template>
  <!-- Extension slots: presets:before|after, presets/preset:badges|actions (header is rendered by FixtureSidebar) -->
  <PmPanel id="presets" :manual="['header']" class="flex flex-col h-full overflow-hidden">
    <!-- Unsaved changes (above both sides) -->
    <div class="border-b border-border shrink-0">
      <UnsavedChangesList :rows="shownUnsavedChanges" @row-click="openRow" />
    </div>

    <!-- Presets | Layers -->
    <PanelSideSwitch v-model="side" :count="sideCount" :layers-active="lists.hasActiveLayers.value" />

    <div class="flex-1 overflow-y-auto min-h-0">
      <template v-if="side === 'presets'">
        <PresetList />

        <!-- Create Preset (always after the list, as before) + Save selection while fixtures are selected -->
        <div class="px-1.5 pb-1.5 flex flex-wrap justify-center gap-x-2">
          <Button
            variant="outline"
            class="mt-5 h-7 text-[10px] uppercase tracking-widest font-semibold gap-1.5"
            :disabled="!shownHasUnsaved && !lists.hasActiveLayers.value"
            data-testid="save-preset"
            @click="quickSave"
            :title="`Save as new preset (${shortcutLabel('design.savePreset') ?? 'no shortcut'})`"
          >
            <Save class="size-3" />
            Create Preset <span v-if="shortcutLabel('design.savePreset')" class="opacity-50 ml-1 font-normal capitalize tracking-normal">({{ shortcutLabel('design.savePreset') }})</span>
          </Button>
          <Button
            v-if="selectedFixtures.length > 0"
            variant="outline"
            class="mt-5 h-7 text-[10px] uppercase tracking-widest font-semibold gap-1.5"
            title="Save the selected fixtures as a new preset"
            data-testid="save-selection"
            @click="saveSelection"
          >
            <Save class="size-3" />
            Save selection as preset ({{ selectedFixtures.length }})
          </Button>
        </div>
      </template>
      <LayersList v-else />
    </div>
  </PmPanel>
</template>

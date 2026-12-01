<script setup lang="ts">
import { ref, computed, watch, nextTick } from 'vue';
import type { Fixture } from '~/utils/engine/core/fixture';
import { usePresets, extractCategories } from '~/components/engine/composables/use-presets';
import { resolvePreset } from '~/components/engine/composables/preset-resolve';
import { isEffectCategory } from '~/components/engine/composables/preset-effects';
import { setActivePreset, toggleActivePreset } from '~/components/engine/composables/preset-activation';
import { useHistory } from '~/components/engine/composables/use-history';
import type { SceneNode } from '~/utils/engine/core/group';
import { useShortcuts } from '~/components/engine/composables/use-shortcuts';
import { shortcutLabel } from '~/composables/use-shortcut-bindings';
import { SavePresetCommand, DeletePresetCommand, OverwritePresetCommand } from '~/components/engine/commands/preset-commands';
import { UpdatePresetMetadataCommand } from '~/components/engine/commands/update-preset-metadata-command';
import type { Preset, PresetCategory, PresetCategoryType } from '~/utils/engine/preset-types';
import { CHANNEL_CATEGORIES } from '~/utils/engine/channel-categories';
import { newPrefixedId } from '~/utils/ids';
import {
  Settings,
  Save,
  X,
  Check,
  Trash2,
  Play,
  Square,
  GitFork,
  Zap,
  Activity,
  Layers,
  RotateCcw,
} from 'lucide-vue-next';
import { useEngineStore } from '~/stores/engine-store';
import { useGlobalContextMenu, type ContextMenuItemOption } from '~/composables/useGlobalContextMenu';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
  DropdownMenuPortal,
} from '@/components/ui/dropdown-menu';
import { Button } from '@/components/ui/button';
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from '@/components/ui/accordion';
import { AccordionHeader } from 'reka-ui';
import { Input } from '@/components/ui/input';


// ─── Props & Emits ────────────────────────────────────────────────────────────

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
  /** Called when a preset subgroup is clicked — selects those fixture IDs */
  (e: 'selectFixtures', ids: (string | number)[]): void;
  /** Called when a category item is clicked — opens that tab in the properties panel */
  (e: 'openPropertiesTab', tab: string, isModifier?: boolean, effectId?: string): void;
}>();

// ─── Preset state ─────────────────────────────────────────────────────────────

const {
  savedPresets,
  selectedPresetId,
  getUnsavedChanges,
  getActivePresetResolved,
} = usePresets();

import { getPresetMainColor } from '~/utils/engine/preset-color';

function presetDisplayColor(preset: Preset): string {
  return getPresetMainColor(preset);
}

const history = useHistory();
const engineStore = useEngineStore();

function resetAll() {
  engineStore.clearAllOverrides();
}

// Shortcuts
useShortcuts([
  { id: 'design.savePreset', handler: () => quickSave() },
  { id: 'design.overwritePreset', handler: () => overwriteActivePreset() },
]);

// ─── Unsaved changes (reactive, recomputed on fixture changes) ────────────────

const unsavedChanges = computed(() => {
  history.version.value;         // Re-evaluate on undo/redo
  void engineStore.channelValuesTick; // ... and on every channel value change (plain chaser configs)
  return getUnsavedChanges(props.fixtures, engineStore.effects, props.nodes);
});
const hasUnsaved = computed(() => unsavedChanges.value.length > 0);
/** What the template shows: the live diff while the panel is shown, else the last one (hidden). */
const shownUnsavedChanges = computed<PresetCategory[]>(prev => (props.active ? unsavedChanges.value : (prev ?? [])));
const shownHasUnsaved = computed(() => shownUnsavedChanges.value.length > 0);

const basePresets = computed(() => {
  return savedPresets.value.filter(p => !p.basePresetId);
});

function getVariants(baseId: string) {
  return savedPresets.value.filter(p => p.basePresetId === baseId);
}

const activeBaseId = computed(() => {
  if (!selectedPresetId.value) return null;
  const p = savedPresets.value.find(p => p.id === selectedPresetId.value);
  return p?.basePresetId || p?.id || null;
});

// ─── Save preset ─────────────────────────────────────────────────────────────

function quickSave() {
  const name = `Preset ${savedPresets.value.length + 1}`;
  // Capture ALL currently programmed channels (null = no diff, full snapshot)
  const categories = extractCategories(props.fixtures, engineStore.effects, null, props.nodes);
  const id = newPrefixedId('preset'); // UUID (ADR 0004 D6)
  const preset: Preset = {
    id,
    name,
    createdAt: new Date().toISOString(),
    categories,
  };
  history.execute(new SavePresetCommand(
    preset,
    () => savedPresets.value,
    (presets) => { savedPresets.value = presets; },
    () => selectedPresetId.value,
    (id) => { selectedPresetId.value = id; }
  ));
  nextTick(() => startRename(preset));
}

// ... handleOverwrite remains unchanged
function handleOverwrite(preset: Preset) {
  const oldCats = preset.categories;
  
  let diffBase: Preset | null = null;
  if (preset.basePresetId) {
    const rawBase = savedPresets.value.find(p => p.id === preset.basePresetId);
    if (rawBase) {
      diffBase = resolvePreset(rawBase, savedPresets.value);
    }
  }

  const newCats = extractCategories(props.fixtures, engineStore.effects, diffBase, props.nodes);
  
  history.execute(new OverwritePresetCommand(
    preset.id,
    preset.name,
    oldCats,
    newCats,
    () => savedPresets.value,
    (presets) => { savedPresets.value = presets; }
  ));
}

function quickSaveVariant(basePreset: Preset) {
  if (basePreset.type === 'overwrite') return;
  const existingVariants = getVariants(basePreset.id || basePreset.basePresetId!);
  const name = `Variant ${existingVariants.length + 1}`;
  const resolvedBase = resolvePreset(basePreset, savedPresets.value);
  const categories = extractCategories(props.fixtures, engineStore.effects, resolvedBase, props.nodes);
  const id = newPrefixedId('preset'); // UUID (ADR 0004 D6)
  const preset: Preset = {
    id,
    name,
    basePresetId: basePreset.basePresetId || basePreset.id,
    type: 'normal',
    createdAt: new Date().toISOString(),
    categories,
  };
  history.execute(new SavePresetCommand(
    preset,
    () => savedPresets.value,
    (presets) => { savedPresets.value = presets; },
    () => selectedPresetId.value,
    (id) => { selectedPresetId.value = id; }
  ));
  nextTick(() => startRename(preset));
}

import type { OverwriteTarget, PresetType } from '~/utils/engine/preset-types';
import PmPanel from '~/components/primitives/PmPanel.vue';
import PmListItem from '~/components/primitives/PmListItem.vue';
import ScopeProvider from '~/components/extension-host/ScopeProvider.vue';
import { useScopeSnapshot } from '~/composables/extensions/use-scope';
import { presetView } from '~/utils/extensions/scope-views';

function setPresetType(preset: Preset, type: PresetType, target: OverwriteTarget | undefined = undefined) {
  // An overwrite preset can't have variants — block the switch if any exist.
  if (type === 'overwrite' && getVariants(preset.id).length > 0) return;
  history.execute(new UpdatePresetMetadataCommand(
    preset.id,
    { type: preset.type, overwriteTarget: preset.overwriteTarget ?? null, color: preset.color ?? null },
    // Switching to overwrite clears any per-preset color override.
    { type, overwriteTarget: target ?? null, color: type === 'overwrite' ? null : preset.color ?? null },
    () => savedPresets.value,
    (presets) => { savedPresets.value = presets; },
  ));
}

function canOverwrite(preset: Preset) {
  return getVariants(preset.id).length === 0;
}

function getVariantTypeDescription(variant: Preset) {
  if (variant.type === 'flash') return 'Flash: Active only while triggered';
  if (variant.type === 'overwrite') return `Overwrite: Replaces the global ${variant.overwriteTarget || 'FX'} button`;
  return 'Normal: Standard preset variant';
}

function handleDeletePreset(preset: Preset) {
  history.execute(new DeletePresetCommand(
    preset,
    () => savedPresets.value,
    (presets) => { savedPresets.value = presets; },
    () => selectedPresetId.value,
    (id) => { selectedPresetId.value = id; }
  ));
}

// ─── Rename state ─────────────────────────────────────────────────────────────

const renamingId = ref<string | null>(null);
const renameValue = ref('');
const renameInputRef = ref<any[]>([]);

function startRename(preset: Preset) {
  renamingId.value = preset.id;
  renameValue.value = preset.name;
  nextTick(() => {
    // Attempt focus on all rendered refs (only one should actually be rendered at a time anyway)
    renameInputRef.value.forEach(el => {
      if (!el) return;
      const inputEl = el?.$el || el;
      if (inputEl && typeof inputEl.focus === 'function') {
        inputEl.focus();
        if (typeof inputEl.select === 'function') {
          inputEl.select();
        }
      } else if (inputEl && inputEl.querySelector) {
        const inner = inputEl.querySelector('input');
        if (inner) {
          inner.focus();
          inner.select();
        }
      }
    });
  });
}

function confirmRename() {
  if (!renamingId.value) return;
  const id = renamingId.value;
  const preset = savedPresets.value.find(p => p.id === id);
  if (!preset) { renamingId.value = null; return; }
  const newName = renameValue.value.trim() || 'Untitled';
  if (newName !== preset.name) {
    history.execute(new UpdatePresetMetadataCommand(
      id,
      { name: preset.name },
      { name: newName },
      () => savedPresets.value,
      (presets) => { savedPresets.value = presets; },
    ));
  }
  renamingId.value = null;
}

function handleRenameKeydown(e: KeyboardEvent) {
  if (e.key === 'Enter') confirmRename();
  if (e.key === 'Escape') renamingId.value = null;
}

function handlePresetColorChange(preset: Preset, newColor: string) {
  const before = preset.color ?? null;
  const after = newColor || null;
  if (before === after) return;
  history.execute(new UpdatePresetMetadataCommand(
    preset.id,
    { color: before },
    { color: after },
    () => savedPresets.value,
    (presets) => { savedPresets.value = presets; },
  ));
}

function handleRenameBlur() {
  if (renamingId.value) {
    confirmRename();
  }
}

// ─── Category icons ───────────────────────────────────────────────────────────

function getCategoryIcon(type: PresetCategoryType) {
  if (type === 'other') return Settings;
  // Map PresetCategoryType to ChannelCategoryKey where the names differ slightly
  const typeMap: Record<PresetCategoryType, string> = {
    color: 'color',
    movement: 'position',
    beam: 'beam',
    dimmer: 'intensity',
    other: 'control',
  };
  const key = typeMap[type];
  const cat = CHANNEL_CATEGORIES.find(c => c.id === key);
  return cat?.icon || Settings;
}

// ─── Accordion state ──────────────────────────────────────────────────────────

/** Track which preset is open in the accordion (single-open) */
const openPreset = ref<string | undefined>(undefined);

watch(selectedPresetId, (id) => {
  const activeBase = activeBaseId.value;
  if (activeBase && openPreset.value !== activeBase) openPreset.value = activeBase;
});

watch(activeBaseId, (baseId) => {
  if (baseId && openPreset.value !== baseId) openPreset.value = baseId;
});

function togglePresetApply(preset: Preset) {
  const willActivate = selectedPresetId.value !== preset.id;
  toggleActivePreset(preset.id);
  if (willActivate) openPreset.value = preset.basePresetId || preset.id;
}

// ─── Selection helpers ────────────────────────────────────────────────────────

// Map PresetCategoryType to ChannelCategoryKey for the right properties panel
const categoryTypeToTab: Record<PresetCategoryType, string> = {
  color: 'color',
  movement: 'position',
  beam: 'beam',
  dimmer: 'intensity',
  other: 'control',
};

function handleCategoryClick(category: PresetCategory, preset: Preset) {
  if (selectedPresetId.value !== preset.id) {
    setActivePreset(preset.id);
  }
  emit('selectFixtures', category.fixtureIds);
  const effectId = isEffectCategory(category) ? category.effect?.id : undefined;
  emit('openPropertiesTab', categoryTypeToTab[category.type] ?? 'control', isEffectCategory(category), effectId);
}

function handleUnsavedCategoryClick(category: PresetCategory) {
  emit('selectFixtures', category.fixtureIds);
  const effectId = isEffectCategory(category) ? category.effect?.id : undefined;
  emit('openPropertiesTab', categoryTypeToTab[category.type] ?? 'control', isEffectCategory(category), effectId);
}

function overwriteActivePreset() {
  if (selectedPresetId.value && hasUnsaved.value) {
    const preset = savedPresets.value.find(p => p.id === selectedPresetId.value);
    if (preset) handleOverwrite(preset);
  }
}

function createPresetFromSelection(selectedIds: Set<string | number>) {
  const selectedFixtures = props.fixtures.filter(f => selectedIds.has(f.id));
  if (selectedFixtures.length === 0) return;

  const name = `Preset ${savedPresets.value.length + 1}`;
  const categories = extractCategories(selectedFixtures, engineStore.effects, null, props.nodes);
  const id = newPrefixedId('preset'); // UUID (ADR 0004 D6)
  const preset: Preset = {
    id,
    name,
    createdAt: new Date().toISOString(),
    categories,
  };
  history.execute(new SavePresetCommand(
    preset,
    () => savedPresets.value,
    (presets) => { savedPresets.value = presets; },
    () => selectedPresetId.value,
    (id) => { selectedPresetId.value = id; }
  ));
  nextTick(() => startRename(preset));
}

const { openMenu } = useGlobalContextMenu();

/** Scopes captured when opening a preset context menu (slot `context-menu/preset:items`). */
const scopeSnapshot = useScopeSnapshot();

function onPresetContextMenu(e: MouseEvent, preset: Preset) {
  const isSelected = selectedPresetId.value === preset.id;
  const options: ContextMenuItemOption[] = [
    {
      label: isSelected ? 'Stop' : 'Play',
      variant: isSelected ? 'destructive' : 'default',
      action: () => togglePresetApply(preset),
    },
    { isSeparator: true },
    {
      label: 'Rename',
      action: () => startRename(preset),
    },
    { isSeparator: true },
    {
      label: preset.basePresetId ? 'Delete Variant' : 'Delete Preset',
      icon: Trash2,
      variant: 'destructive',
      action: () => handleDeletePreset(preset),
    },
  ];

  openMenu(e, options, { id: 'preset', scopes: { ...scopeSnapshot.value, preset: presetView(preset) } });
}

defineExpose({
  quickSave,
  quickSaveVariant,
  overwriteActivePreset,
  createPresetFromSelection,
  hasUnsaved,
  selectedPresetId,
  basePresets,
  getVariants,
  activeBaseId
});
</script>

<template>
  <!-- Extension slots: presets:before|after, presets/preset:badges|actions (header is rendered by FixtureSidebar) -->
  <PmPanel id="presets" :manual="['header']" class="flex flex-col h-full overflow-hidden">
      <!-- ─── Unsaved Changes Section ──────────────────────────────────────── -->
      <div class="border-b border-border shrink-0">
        <!-- Unsaved Changes header -->

        <!-- Unsaved changes list (max ~5 items before scroll) -->
        <div class="h-40 overflow-y-auto pb-5" >
          <div v-if="!shownHasUnsaved" class="px-3 py-3 text-[10px] text-muted-foreground opacity-50">
            No changes in programmer
          </div>
          <div v-else class="py-1 px-1.5 space-y-0.5">
            <button
              v-for="(category, idx) in shownUnsavedChanges"
              :key="idx"
              class="flex items-center gap-2 w-full px-2 py-1.5 rounded-sm text-xs hover:bg-accent/60 transition-colors group/ucat text-left"
              @click="handleUnsavedCategoryClick(category)"
            >
              <component
                :is="getCategoryIcon(category.type)"
                class="size-3.5 shrink-0 transition-colors"
                :class="isEffectCategory(category) ? 'text-modifier' : 'text-foreground'"
              />
              <span 
                class="flex-1 truncate transition-colors"
                :class="isEffectCategory(category) ? 'text-modifier font-medium' : 'text-foreground'"
              >
                {{ category.label }}
              </span>
              <span 
                class="opacity-0 group-hover/ucat:opacity-70 transition-opacity text-[10px] shrink-0"
                :class="isEffectCategory(category) ? 'text-modifier' : 'text-foreground'"
              >
                {{ isEffectCategory(category) ? '(Effect)' : '(Value)' }}
              </span>
            </button>
          </div>
        </div>
      </div>

      <!-- ─── Saved Presets Section ────────────────────────────────────────── -->
      <div class="h-12 flex flex-row items-center justify-between px-4 border-b border-border bg-sidebar">
        <span class="font-semibold text-xs tracking-wider uppercase text-muted-foreground">
          Presets
        </span>
        <div class="flex items-center gap-2">
          <button
            type="button"
            class="flex items-center gap-1 px-2 py-1 rounded text-[10px] font-medium text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
            title="Reset all channels and clear all modifiers (Blackout)"
            @click="resetAll"
          >
            <RotateCcw class="size-3" />
            Reset
          </button>
          <span
            class="text-[10px] tabular-nums text-muted-foreground"
            :class="{ 'text-foreground': savedPresets.length > 0 }"
          >
            {{ savedPresets.length }}
          </span>
        </div>
      </div>

      <!-- ─── Presets accordion list ──────────────────────────────────────── -->
      <div class="flex-1 overflow-y-auto min-h-0">
        <div v-if="savedPresets.length === 0" class="flex flex-col items-start p-6 gap-3 text-muted-foreground opacity-60">
          <Save class="size-6 self-center mx-auto" />
          <span class="text-sm font-semibold text-foreground w-full text-center">No Presets</span>
          <p class="text-xs text-center">Presets allow you to save and recall channel values and effects across multiple fixtures.</p>
        </div>

        <Accordion v-else v-model="openPreset" type="single" collapsible class="px-1.5 py-1.5 space-y-0.5">
          <ScopeProvider v-for="preset in basePresets" :key="preset.id" name="preset" :get="() => presetView(preset)">
          <PmListItem
            id="preset"
            :as="AccordionItem"
            :manual="['badges', 'actions']"
            v-slot="{ Badges, Actions }"
            :value="preset.id"
            class="rounded-md overflow-hidden !border-b border border-border/50 bg-background/20"
          >
            <!-- Custom header: rename/delete + accordion trigger -->
            <AccordionHeader class="w-full relative" @contextmenu.prevent="onPresetContextMenu($event, preset)">
              <AccordionTrigger
                class="flex-1 px-3 py-2 text-xs font-medium hover:no-underline border-border/40
                       transition-colors [&>svg]:hidden flex items-center justify-between w-full"
                :class="[selectedPresetId === preset.id ? 'text-primary' : 'text-foreground']"
              >
                <div class="flex items-center gap-2 flex-1 min-w-0 w-full" @dblclick.stop="startRename(preset)">
                  <!-- Color swatch (manual override; defaults to derived color) -->
                  <label
                    v-if="preset.type !== 'overwrite'"
                    class="relative shrink-0 size-3 rounded-full ring-1 ring-border/40 cursor-pointer overflow-hidden"
                    :style="{ backgroundColor: presetDisplayColor(preset) }"
                    :title="preset.color ? 'Klick: Farbe ändern' : 'Farbe aus Preset abgeleitet — Klick zum Überschreiben'"
                    @click.stop
                  >
                    <input
                      type="color"
                      class="absolute inset-0 opacity-0 cursor-pointer"
                      :value="presetDisplayColor(preset)"
                      @change="(e) => handlePresetColorChange(preset, (e.target as HTMLInputElement).value)"
                    />
                  </label>

                  <!-- Name or rename input -->
                  <template v-if="renamingId === preset.id">
                    <Input
                      ref="renameInputRef"
                      v-model="renameValue"
                      class="h-5 text-xs px-1 py-0 flex-1 min-w-0"
                      @keydown.prevent.enter="confirmRename"
                      @keydown.prevent.escape="renamingId = null"
                      @blur="handleRenameBlur"
                      @click.stop
                      autofocus
                    />
                  </template>
                  <template v-else>
                    <span class="flex-1 text-left truncate">{{ preset.name }}</span>
                  </template>
                  <component :is="Badges" />
                </div>

                <!-- Action buttons -->
                <div class="flex items-center">
                  <component :is="Actions" />
                  <!-- Preset Type Dropdown -->
                  <DropdownMenu>
                    <DropdownMenuTrigger as-child>
                      <button
                        type="button"
                        class="flex items-center justify-center p-1.5 text-xs hover:opacity-100 opacity-60 transition-opacity text-foreground"
                        :title="getVariantTypeDescription(preset)"
                        @click.stop
                      >
                        <Zap v-if="preset.type === 'flash'" class="size-3.5 shrink-0 text-yellow-500" />
                        <template v-else-if="preset.type === 'overwrite'">
                          <Activity class="size-3.5 shrink-0 text-orange-500" />
                          <span class="ml-1 text-[9px] uppercase font-bold text-orange-500">{{ preset.overwriteTarget?.substring(0, 3) || 'FX' }}</span>
                        </template>
                        <Layers v-else class="size-3.5 shrink-0" />
                      </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent class="w-40">
                      <DropdownMenuItem :class="{'text-primary': !preset.type || preset.type === 'normal'}" @click.stop="setPresetType(preset, 'normal')">
                        <Layers class="mr-3 size-4 opacity-70" /> Normal
                      </DropdownMenuItem>
                      <DropdownMenuItem :class="{'text-primary': preset.type === 'flash'}" @click.stop="setPresetType(preset, 'flash')">
                        <Zap class="mr-3 size-4 opacity-70" /> Flash
                      </DropdownMenuItem>
                      <DropdownMenuSub>
                        <DropdownMenuSubTrigger :class="{'text-primary': preset.type === 'overwrite', 'opacity-40 pointer-events-none': !canOverwrite(preset)}">
                          <Activity class="mr-3 size-4 opacity-70" /> Overwrite
                        </DropdownMenuSubTrigger>
                        <DropdownMenuPortal>
                          <DropdownMenuSubContent class="w-32">
                            <DropdownMenuItem :class="{'text-primary': preset.type === 'overwrite' && preset.overwriteTarget === 'strobe'}" @click.stop="setPresetType(preset, 'overwrite', 'strobe')">
                              Strobe
                            </DropdownMenuItem>
                            <DropdownMenuItem :class="{'text-primary': preset.type === 'overwrite' && preset.overwriteTarget === 'blind'}" @click.stop="setPresetType(preset, 'overwrite', 'blind')">
                              Blind
                            </DropdownMenuItem>
                            <DropdownMenuItem :class="{'text-primary': preset.type === 'overwrite' && preset.overwriteTarget === 'blackout'}" @click.stop="setPresetType(preset, 'overwrite', 'blackout')">
                              Blackout
                            </DropdownMenuItem>
                          </DropdownMenuSubContent>
                        </DropdownMenuPortal>
                      </DropdownMenuSub>
                    </DropdownMenuContent>
                  </DropdownMenu>

                  <!-- Create Variant button -->
                  <button
                    type="button"
                    v-if="activeBaseId === preset.id && shownHasUnsaved && preset.type !== 'overwrite'"
                    class="flex items-center justify-center p-1.5 text-xs font-medium hover:opacity-100 opacity-60 transition-opacity text-foreground"
                    @click.stop="quickSaveVariant(preset)"
                    title="Create Variant from current changes"
                  >
                    <GitFork class="size-3.5 shrink-0" />
                  </button>

                  <!-- Overwrite button for base preset -->
                  <button
                    type="button"
                    v-if="selectedPresetId === preset.id && shownHasUnsaved"
                    class="flex items-center justify-center p-1.5 text-xs font-medium hover:opacity-100 opacity-60 transition-opacity"
                    @click.stop="handleOverwrite(preset)"
                    :title="`Overwrite Preset with current changes (${shortcutLabel('design.overwritePreset') ?? 'no shortcut'})`"
                  >
                    <Save class="size-3.5 shrink-0 text-foreground" />
                  </button>

                  <!-- Play / Stop button -->
                  <button
                      type="button"
                      class="flex items-center justify-center pl-2 pr-3 py-1 text-xs font-medium hover:opacity-80 transition-opacity"
                      @click.stop="togglePresetApply(preset)"
                    >
                      <Square
                        v-if="selectedPresetId === preset.id"
                        class="size-3.5 shrink-0 fill-primary text-primary"
                      />
                      <Play
                        v-else
                        class="size-3.5 text-muted-foreground/50 hover:text-muted-foreground shrink-0 transition-colors"
                      />
                  </button>
                </div>
              </AccordionTrigger>
            </AccordionHeader>

            <!-- Categories inside the preset -->
            <AccordionContent class="pb-0">
              <div class="py-1 px-1 border-t border-border/30">
                <div v-if="preset.categories.length > 0">
                  <button
                    v-for="(category, idx) in preset.categories"
                    :key="idx"
                    class="flex items-center gap-2 w-full px-2 py-1.5 rounded-sm text-xs
                           hover:bg-accent/60 transition-colors group/cat text-left"
                    @click="handleCategoryClick(category, preset)"
                  >
                    <component
                      :is="getCategoryIcon(category.type)"
                      class="size-3.5 shrink-0 transition-colors"
                      :class="isEffectCategory(category) ? 'text-modifier' : 'text-muted-foreground group-hover/cat:text-foreground'"
                    />
                    <span 
                      class="flex-1 truncate transition-colors"
                      :class="isEffectCategory(category) ? 'text-modifier font-medium' : 'text-muted-foreground group-hover/cat:text-foreground'"
                    >
                      {{ category.label }}
                    </span>
                    <div class="relative flex items-center justify-end w-12 shrink-0">
                      <span class="group-hover/cat:opacity-0 opacity-100 text-muted-foreground/50 transition-opacity text-[9px] tabular-nums text-right w-full absolute pointer-events-none">
                        {{ category.fixtureIds.length }} fixture{{ category.fixtureIds.length !== 1 ? 's' : '' }}
                      </span>
                      <span 
                        class="opacity-0 group-hover/cat:opacity-70 transition-opacity text-[10px] tabular-nums text-right w-full"
                        :class="isEffectCategory(category) ? 'text-modifier' : 'text-muted-foreground group-hover/cat:text-foreground'"
                      >
                        {{ isEffectCategory(category) ? '(Effect)' : '(Value)' }}
                      </span>
                    </div>
                  </button>
                </div>

                <!-- Variants Loop -->
                <div v-for="variant in getVariants(preset.id)" :key="variant.id" class="relative mt-2">
                  <!-- The main branch line for this variant -->
                  <div class="absolute left-3 top-0 bottom-0 w-px bg-primary/20 pointer-events-none" />
                  
                  <!-- Variant Header -->
                  <div 
                    class="relative flex items-center justify-between w-full px-2 py-1 text-xs font-medium transition-colors group/var" 
                    :class="selectedPresetId === variant.id ? 'text-primary' : 'text-foreground'"
                    @contextmenu.prevent="onPresetContextMenu($event, variant)"
                  >
                    <!-- horizontal tick -->
                    <div class="absolute left-3 top-1/2 w-3 border-t border-primary/20 pointer-events-none" />
                    
                    <div class="flex items-center gap-2 flex-1 min-w-0 w-full pl-5" @dblclick.stop="startRename(variant)">
                        <label
                          v-if="variant.type !== 'overwrite'"
                          class="relative shrink-0 size-3 rounded-full ring-1 ring-border/40 cursor-pointer overflow-hidden"
                          :style="{ backgroundColor: presetDisplayColor(variant) }"
                          :title="variant.color ? 'Klick: Farbe ändern' : 'Farbe aus Preset abgeleitet — Klick zum Überschreiben'"
                          @click.stop
                        >
                          <input
                            type="color"
                            class="absolute inset-0 opacity-0 cursor-pointer"
                            :value="presetDisplayColor(variant)"
                            @change="(e) => handlePresetColorChange(variant, (e.target as HTMLInputElement).value)"
                          />
                        </label>
                        <template v-if="renamingId === variant.id">
                          <Input ref="renameInputRef" v-model="renameValue" class="h-5 text-xs px-1 py-0 flex-1 min-w-0" @keydown.prevent.enter="confirmRename" @keydown.prevent.escape="renamingId = null" @blur="handleRenameBlur" @click.stop autofocus />
                        </template>
                        <template v-else>
                          <span class="flex-1 text-left truncate">{{ variant.name }}</span>
                        </template>
                    </div>

                    <div class="flex items-center transition-opacity" :class="selectedPresetId === variant.id ? 'opacity-100' : 'opacity-80 group-hover/var:opacity-100'">
                        <!-- Preset Type Dropdown -->
                        <DropdownMenu>
                          <DropdownMenuTrigger as-child>
                            <button
                              type="button"
                              class="flex items-center justify-center p-1.5 text-xs hover:opacity-100 opacity-60 transition-opacity text-foreground"
                              :title="getVariantTypeDescription(variant)"
                              @click.stop
                            >
                              <Zap v-if="variant.type === 'flash'" class="size-3.5 shrink-0 text-yellow-500" />
                              <template v-else-if="variant.type === 'overwrite'">
                                <Activity class="size-3.5 shrink-0 text-orange-500" />
                                <span class="ml-1 text-[9px] uppercase font-bold text-orange-500">{{ variant.overwriteTarget?.substring(0, 3) || 'FX' }}</span>
                              </template>
                              <Layers v-else class="size-3.5 shrink-0" />
                            </button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent class="w-40">
                            <DropdownMenuItem :class="{'text-primary': !variant.type || variant.type === 'normal'}" @click.stop="setPresetType(variant, 'normal')">
                              <Layers class="mr-3 size-4 opacity-70" /> Normal
                            </DropdownMenuItem>
                            <DropdownMenuItem :class="{'text-primary': variant.type === 'flash'}" @click.stop="setPresetType(variant, 'flash')">
                              <Zap class="mr-3 size-4 opacity-70" /> Flash
                            </DropdownMenuItem>
                            <DropdownMenuSub>
                              <DropdownMenuSubTrigger :class="{'text-primary': variant.type === 'overwrite'}">
                                <Activity class="mr-3 size-4 opacity-70" /> Overwrite
                              </DropdownMenuSubTrigger>
                              <DropdownMenuPortal>
                                <DropdownMenuSubContent class="w-32">
                                  <DropdownMenuItem :class="{'text-primary': variant.type === 'overwrite' && variant.overwriteTarget === 'strobe'}" @click.stop="setPresetType(variant, 'overwrite', 'strobe')">
                                    Strobe
                                  </DropdownMenuItem>
                                  <DropdownMenuItem :class="{'text-primary': variant.type === 'overwrite' && variant.overwriteTarget === 'blind'}" @click.stop="setPresetType(variant, 'overwrite', 'blind')">
                                    Blind
                                  </DropdownMenuItem>
                                  <DropdownMenuItem :class="{'text-primary': variant.type === 'overwrite' && variant.overwriteTarget === 'blackout'}" @click.stop="setPresetType(variant, 'overwrite', 'blackout')">
                                    Blackout
                                  </DropdownMenuItem>
                                </DropdownMenuSubContent>
                              </DropdownMenuPortal>
                            </DropdownMenuSub>
                          </DropdownMenuContent>
                        </DropdownMenu>

                        <!-- Variant Overwrite -->
                        <button type="button" v-if="selectedPresetId === variant.id && shownHasUnsaved" class="p-1.5 text-xs hover:opacity-100 opacity-60 text-foreground" @click.stop="handleOverwrite(variant)" title="Overwrite Variant">
                          <Save class="size-3.5 shrink-0" />
                        </button>
                        
                        <!-- Variant Play/Stop -->
                        <button type="button" class="pl-2 pr-1 py-1 text-xs hover:opacity-80" @click.stop="togglePresetApply(variant)">
                          <Square v-if="selectedPresetId === variant.id" class="size-3.5 fill-primary text-primary shrink-0" />
                          <Play v-else class="size-3.5 text-muted-foreground/50 hover:text-muted-foreground shrink-0 transition-colors" />
                        </button>
                    </div>
                  </div>

                  <!-- Variant Categories -->
                  <div class="pl-6 pb-2 relative">
                    <button v-for="(cat, vIdx) in variant.categories" :key="vIdx" class="flex items-center gap-2 w-full px-2 py-1.5 rounded-sm text-xs hover:bg-accent/60 transition-colors text-left group/vcat" @click="handleCategoryClick(cat, variant)">
                        <component :is="getCategoryIcon(cat.type)" class="size-3.5 shrink-0 transition-colors" :class="isEffectCategory(cat) ? 'text-modifier' : 'text-muted-foreground group-hover/vcat:text-foreground'" />
                        <span class="flex-1 truncate transition-colors" :class="isEffectCategory(cat) ? 'text-modifier font-medium' : 'text-muted-foreground group-hover/vcat:text-foreground'">{{ cat.label }}</span>
                        <!-- Variant category info -->
                        <span 
                          class="opacity-0 group-hover/vcat:opacity-70 transition-opacity text-[10px] shrink-0"
                          :class="isEffectCategory(cat) ? 'text-modifier' : 'text-muted-foreground group-hover/vcat:text-foreground'"
                        >
                          {{ isEffectCategory(cat) ? '(Effect)' : '(Value)' }}
                        </span>
                    </button>
                  </div>
                </div>

              </div>
            </AccordionContent>
          </PmListItem>
          </ScopeProvider>
        </Accordion>

        <!-- Save as Preset button (always after the list) -->
        <div class="px-1.5 pb-1.5 flex justify-center">
          <Button
            variant="outline"
            class="mt-5 h-7 text-[10px] uppercase tracking-widest font-semibold gap-1.5"
            :disabled="!shownHasUnsaved"
            @click="quickSave"
            :title="`Save as new preset (${shortcutLabel('design.savePreset') ?? 'no shortcut'})`"
          >
            <Save class="size-3" />
            Create Preset <span v-if="shortcutLabel('design.savePreset')" class="opacity-50 ml-1 font-normal capitalize tracking-normal">({{ shortcutLabel('design.savePreset') }})</span>
          </Button>
        </div>
      </div>
    </PmPanel>
</template>

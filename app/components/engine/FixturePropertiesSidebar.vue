<script setup lang="ts">
import { ref, computed, watch, watchEffect, inject, nextTick, toRaw } from 'vue';
import { onClickOutside } from '@vueuse/core';
import { ScrollArea } from '@/components/ui/scroll-area';
import { OctagonX, ListOrdered } from 'lucide-vue-next';
import {
  CHANNEL_CATEGORIES,
  TAB_ORDER,
  getAvailableCategories
} from '~/utils/engine/channel-categories';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { SceneNode } from '~/utils/engine/core/group';
import { collectFixtures, isCoveredBySelection } from '~/utils/engine/scene-tree';
import type { ChannelType } from '~/utils/engine/types';
import FixturePropertiesTabBar from './FixturePropertiesTabBar.vue';
import FixturePropertiesChannelList from './FixturePropertiesChannelList.vue';
import { provideSidebarLock } from '~/utils/engine/composables/use-sidebar-lock';
import { FLOATING_OVERLAY_SELECTORS, isOverlayInteraction } from '~/utils/floating-overlay';
import { syncCategoryBeforeEdit } from '~/utils/engine/composables/use-category-sync';
import { useHistory } from '~/components/engine/composables/use-history';
import { type SnapshotMap } from './commands/set-channel-values-command';
import { useChannelValueHistory } from './composables/use-channel-value-history';
import { useChannelSections } from './composables/use-channel-sections';
import { SetModifiersCommand } from '~/components/engine/commands/set-modifiers-command';
import { cloneModifiers } from '~/utils/engine/modifiers';
import { usePresets } from '~/components/engine/composables/use-presets';
import PmPanel from '~/components/primitives/PmPanel.vue';
import PmPanelSection from '~/components/primitives/PmPanelSection.vue';
import { provideScope } from '~/composables/extensions/provide-scope';
import { fixtureView } from '~/utils/extensions/scope-views';
import { modelTick } from '~/utils/extensions/model-tick';
import type { SignatureTarget } from '@pixelmapper/extension-api';
import { useEngineStore } from '~/stores/engine-store';
import { useEffectEditorStore } from '~/stores/effect-editor-store';
import { useActiveEffectSync } from '~/composables/effects/use-active-effect';
import { removeFixturesFromEffects } from '~/utils/effects/effect-identity';
import { programmedCategories } from '~/utils/effects/programmed-categories';
interface Props {
  selectedIds: Set<string | number>;
  fixtures: Fixture[];
  nodes: SceneNode[]; // Need the full scene graph to resolve groups
}

const props = defineProps<Props>();

import type { ChannelCategoryKey } from '~/utils/engine/channel-categories';
import CategoryEffectsManager from './CategoryEffectsManager.vue';
import type { EffectEngine } from '~/utils/engine/engine';

// Effect Engine for modifying modifiers on edits
const effectEngine = inject<EffectEngine>('effectEngine');

// Sidebar close lock: child dropdowns increment this to prevent auto-close
const { openCount: lockedOpenCount } = provideSidebarLock();

// Tabs logic
const activeTab = ref<ChannelCategoryKey | null>(null);
const sidebarRef = ref<HTMLElement | null>(null);

const { captureSnapshots, commitSnapshots } = useChannelValueHistory();
const commandHistory = useHistory();
const { tabChannelFilter, channelSections } = useChannelSections(activeTab, getSelectedFixtures);

// Category Effects Manager reference to access the active configuration
const effectsManager = ref<InstanceType<typeof CategoryEffectsManager> | null>(null);

// ── Effect editor context ─────────────────────────────────────────────────────
// The panel's category and edited fixtures are mirrored into the effect-editor
// store, so `useActiveEffect` (panel tabs, canvas overlay, timeline) can read
// them; the sync keeps the store's shown effect and element ids current (D8).
const engineStore = useEngineStore();
const effectEditor = useEffectEditorStore();
watchEffect(() => {
  effectEditor.setPanelContext(activeTab.value, activeTab.value ? getSelectedFixtures() : []);
});
// The timeline (all channels) asks for another category: open it here; the
// effect sync applies the requested selection once its session is open.
watch(() => effectEditor.categoryRequest, (req) => {
  if (req && req.category !== activeTab.value) activeTab.value = req.category;
});
useActiveEffectSync();

/**
 * Removes fixtures from the motion/texture effects (of one category, or all)
 * as one undo step; used by "Stop" next to the channel reset.
 */
function stopEffects(fixtureIds: (string | number)[], category: ChannelCategoryKey | null, description: string) {
  const scoped = category ? engineStore.effects.filter(e => e.category === category) : engineStore.effects;
  const { changes } = removeFixturesFromEffects(scoped, fixtureIds);
  if (changes.length > 0) engineStore.commitEffectChanges(changes, description);
}

onClickOutside(
  sidebarRef,
  (event) => {
    // Don't close the sidebar if a child floating UI (dropdown, popover) is open
    if (lockedOpenCount.value !== undefined && lockedOpenCount.value > 0) return;
    // Re-check the target here: the `ignore` option below is bypassed whenever
    // an overlay component stops pointerdown propagation (see floating-overlay.ts).
    if (isOverlayInteraction(event.target)) return;
    activeTab.value = null;
    if (effectEngine) effectEngine.activeModifier.value = null;
  },
  {
    ignore: [
      '.viewport', // Don't close when clicking or dragging anywhere on the canvas
      // Teleported floating layers (context menu, dialogs, dropdowns, …) are
      // outside the sidebar DOM but belong to it interaction-wise.
      ...FLOATING_OVERLAY_SELECTORS,
    ],
  }
);

function toggleTab(tab: ChannelCategoryKey) {
  if (effectEngine) effectEngine.activeModifier.value = null;
  if (activeTab.value === tab) {
    activeTab.value = null;
  } else {
    activeTab.value = tab;
  }
}



function stopAllOrSelected() {
  const targetFixtures = props.selectedIds.size > 0 ? getSelectedFixtures() : props.fixtures;
  const snapshots = captureSnapshots(targetFixtures);
  const beforeModifiers = effectEngine ? cloneModifiers(effectEngine.modifiers) : null;
  let modifiersChanged = false;
  
  // Also clear the active preset if "stop all" is used globally (not just for selected subset)
  if (props.selectedIds.size === 0) {
    const { selectedPresetId } = usePresets();
    selectedPresetId.value = null;
  }
  
  for (const f of targetFixtures) {
    for (const ch of f.channels) {
      const isModified = ch.chaserConfig.isPlaying ||
        ch.chaserConfig.stepsCount > 1 ||
        ch.chaserConfig.stepValues.some(v => v !== (ch.defaultValue ?? 0));
      if (isModified) {
        ch.chaserConfig.stepValues = [ch.defaultValue ?? 0];
        ch.chaserConfig.stepsCount = 1;
        ch.chaserConfig.activeEditStep = 0;
        ch.chaserConfig.isPlaying = false;
        ch.value = ch.defaultValue ?? 0;
      }
    }

    if (effectEngine) {
      for (const effect of effectEngine.modifiers) {
        if (effect.targetFixtureIds?.includes(f.id)) {
           effect.targetFixtureIds = effect.targetFixtureIds.filter(id => id !== f.id);
           modifiersChanged = true;
        }
      }
    }
  }
  
  if (effectEngine && modifiersChanged && beforeModifiers) {
      for (let i = effectEngine.modifiers.length - 1; i >= 0; i--) {
        const eff = effectEngine.modifiers[i];
        if (eff && eff.targetFixtureIds?.length === 0) {
           effectEngine.modifiers.splice(i, 1);
        }
      }
      commandHistory.execute(new SetModifiersCommand(effectEngine, beforeModifiers, cloneModifiers(effectEngine.modifiers), 'Stop All Modifiers'));
  }

  commitSnapshots(snapshots, 'Stop All');
  stopEffects(targetFixtures.map(f => f.id), null, 'Stop All Effects');

  // Global stop is also the panel-wide Reset (it replaced the Reset button
  // of the presets header, preset-layers plan L8): clear overrides, the
  // highlight, the remaining effects and the active layers.
  if (props.selectedIds.size === 0) engineStore.clearAllOverrides();
}

function resetActiveTabGroup() {
  if (!activeTab.value) return;
  const fixtures = getSelectedFixtures();
  const snapshots = captureSnapshots(fixtures);
  const beforeModifiers = effectEngine ? cloneModifiers(effectEngine.modifiers) : null;
  let modifiersChanged = false;
  
  for (const f of fixtures) {
    for (const ch of f.channels) {
      if (tabChannelFilter(ch.type, ch.role)) {
        ch.chaserConfig.stepValues = [ch.defaultValue ?? 0];
        ch.chaserConfig.stepsCount = 1;
        ch.chaserConfig.activeEditStep = 0;
        ch.chaserConfig.isPlaying = false;
      }
    }

    if (effectEngine) {
      for (const effect of effectEngine.modifiers) {
         if (effect.targetFixtureIds?.includes(f.id) && effect.targetChannels?.some(t => tabChannelFilter(t))) {
           effect.targetFixtureIds = effect.targetFixtureIds.filter(id => id !== f.id);
           modifiersChanged = true;
         }
      }
    }
  }
  
  if (effectEngine && modifiersChanged && beforeModifiers) {
      for (let i = effectEngine.modifiers.length - 1; i >= 0; i--) {
        const eff = effectEngine.modifiers[i];
        if (eff && eff.targetFixtureIds?.length === 0) {
           effectEngine.modifiers.splice(i, 1);
        }
      }
      commandHistory.execute(new SetModifiersCommand(effectEngine, beforeModifiers, cloneModifiers(effectEngine.modifiers), `Reset ${activeTab.value} Modifiers`));
  }

  commitSnapshots(snapshots, `Reset ${activeTab.value}`);
  stopEffects(fixtures.map(f => f.id), activeTab.value, `Reset ${activeTab.value} Effects`);
}

// ─── Category sync ────────────────────────────────────────────────────────────
// When the user touches a fader, sync all category channels from the richest fixture
// to any blank fixtures in the selection BEFORE the specific value is written.
function handleBeforeChange(fixtures: Fixture[]) {
  syncCategoryBeforeEdit(fixtures, (type, role) => tabChannelFilter(type, role), effectEngine);
}

// Helpers ------------------------------------------------------------------

/**
 * Selected fixtures (directly, through an ancestor group or a group they are
 * linked into), in scene order. One computed for every reader below, so
 * the tree is scanned once per change instead of once per reader.
 */
const selectedFixtures = computed<Fixture[]>((previous) => {
  const selectedIds = props.selectedIds;
  let next: Fixture[];
  if (toRaw(props.nodes) === toRaw(engineStore.sceneNodes)) {
    // The store's tree: the store's cover of the selection (its flat list
    // order; tracks every tree trigger like the flat list did).
    next = selectedIds.size === 0 ? [] : engineStore.coveredBy(selectedIds);
  }
  else {
    // Another tree: track scene changes explicitly (mutated in place, so
    // `props.nodes` keeps its identity).
    void modelTick.value;
    next = selectedIds.size === 0 ? [] : collectFixtures(props.nodes).filter(f => isCoveredBySelection(f, selectedIds));
  }
  return previous && sameFixtures(previous, next) ? previous : next;
});

/** True when both lists hold the same fixtures in the same order. */
function sameFixtures(a: readonly Fixture[], b: readonly Fixture[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** The selected fixtures; readers depend on the model tick as before (they read fixture contents). */
function getSelectedFixtures(): Fixture[] {
  void modelTick.value;
  return selectedFixtures.value;
}

/**
 * The selected fixtures for readers of their channel lists only (category
 * tabs and markers): those change with the patch / channel lists
 * (`patchRevision`) or the tree, not with every drag frame's positions.
 */
function getSelectedChannelFixtures(): Fixture[] {
  if (toRaw(props.nodes) === toRaw(engineStore.sceneNodes)) void engineStore.patchRevision;
  else void modelTick.value;
  return selectedFixtures.value;
}



// Computed tabs visibility -------------------------------------------------

const availableTabs = computed(() => {
  return getAvailableCategories(getSelectedChannelFixtures());
});

// Extension scope: in the position section, `signature` is the pan/tilt target
// of the first selected moving fixture (slot `properties/position:*`). Channel
// controls provide their own, more specific signature.
provideScope('signature', (): SignatureTarget | undefined => {
  if (activeTab.value !== 'position') return undefined;
  for (const f of getSelectedFixtures()) {
    const pan = f.channels.findIndex(c => c.type === 'PAN' && !c.isFine);
    const tilt = f.channels.findIndex(c => c.type === 'TILT' && !c.isFine);
    if (pan >= 0 && tilt >= 0) {
      return {
        signature: 'panTilt',
        fixtureId: f.id,
        channelRefs: [{ channelIndex: pan, type: 'PAN' }, { channelIndex: tilt, type: 'TILT' }],
      };
    }
  }
  return undefined;
});

// Extension scope: the property sidebar exposes `fixture` for a single selection.
provideScope('fixture', () => {
  const selected = getSelectedFixtures();
  return selected.length === 1 ? fixtureView(selected[0]!) : undefined;
});

// Auto-close the sidebar if the selected fixtures no longer support the active category
watch(availableTabs, (tabs) => {
  if (activeTab.value && !tabs[activeTab.value]) {
    activeTab.value = null;
    if (effectEngine) effectEngine.activeModifier.value = null;
  }
});

const activeTabFixtureCount = computed(() => {
  if (!activeTab.value) return 0;
  return availableTabs.value[activeTab.value] ?? 0;
});

// Calculate which categories have any modified values (programmed) or active modifiers
const modifiedCategories = computed<Set<ChannelCategoryKey>>(() => {
  // Chaser configs are plain objects: re-check on every channel value change.
  void engineStore.channelValuesTick;
  const fixtures = getSelectedChannelFixtures();
  // Channel values and motion / texture effects (shared with the timeline).
  const modified = programmedCategories(fixtures, engineStore.effects);

  for (const fixture of fixtures) {
    if (effectEngine) {
      for (const effect of effectEngine.modifiers) {
        if (effect.targetFixtureIds?.includes(fixture.id)) {
           for (const t of (effect.targetChannels || [])) {
              for (const cat of CHANNEL_CATEGORIES) {
                if (cat.id === 'intensity' && t === 'DIMMER') modified.add(cat.id);
                else if (cat.types.includes(t)) modified.add(cat.id);
              }
           }
        }
      }
    }
  }
  return modified;
});

const stopAllTooltip = computed(() => {
  const fixtures = getSelectedFixtures();
  if (fixtures.length > 0) {
    return `Stop functions of ${fixtures.length} fixtures`;
  }
  return 'Reset: stop all functions, clear overrides and layers';
});

// Expose openTab so parent (index.vue) can open a specific tab programmatically.
// `isEffect` (a preset category with motion/texture) opens the Motion tab,
// otherwise Steps. The effect itself follows from category + selection.
function openTab(tabKey: string, isEffect?: boolean, _effectId?: string) {
  activeTab.value = tabKey as typeof activeTab.value;
  nextTick(() => effectEditor.selectTab(isEffect ? 'motion' : 'steps'));
}

defineExpose({ openTab });

</script>

<template>
  <div ref="sidebarRef" class="absolute right-0 top-0 h-full flex pointer-events-none z-50">
    
    <!-- Floating Overlay Panel (extension slots: properties:*) -->
    <PmPanel
      id="properties"
      :manual="['header', 'before', 'after']"
      class="pointer-events-auto absolute right-14 top-4 bottom-4 w-72 flex flex-col bg-background border border-border shadow-2xl rounded-2xl z-10 overflow-hidden transition-all duration-200 ease-out"
      :class="[activeTab ? 'translate-x-0 opacity-100 scale-100' : 'translate-x-4 opacity-0 scale-95 pointer-events-none']"
      v-slot="{ Header: PanelHeader, Before: PanelBefore, After: PanelAfter }"
    >
      <!--
        Panel-level slots (properties:header|before|after) render only while the
        panel is open, so contributions are not mounted behind the hidden panel.
        Header/before sit above the section, after below it with its own scroll
        area; the section takes the rest (it used to be h-full, which pushed
        properties:after out of the clipped panel).
      -->
      <div v-if="activeTab" class="shrink-0 empty:hidden">
        <component :is="PanelHeader" />
        <component :is="PanelBefore" />
      </div>
      <!-- Active category = section (extension slots: properties/<category>:*) -->
      <PmPanelSection
        v-if="activeTab"
        :id="activeTab"
        :key="activeTab"
        :manual="['actions', 'before', 'after', 'items']"
        class="flex flex-col flex-1 min-h-0"
        v-slot="{ Actions, Before, After, Items }"
      >
        <!-- Overlay Header -->
        <div class="p-4 border-b border-border text-sm font-medium capitalize text-muted-foreground flex items-center justify-between">
          <span>{{ activeTab }}</span>
          <div class="flex items-center gap-2">
            <component :is="Actions" />
            <span v-if="activeTab && availableTabs.total > 0" class="text-xs bg-muted text-muted-foreground px-2 py-0.5 rounded-full whitespace-nowrap normal-case">
              {{ activeTabFixtureCount }} of {{ availableTabs.total }} Fixture{{ availableTabs.total === 1 ? '' : 's' }}
            </span>
            <button
               v-if="activeTab"
               @click="resetActiveTabGroup"
               class="p-1 rounded transition-colors"
               :class="!modifiedCategories.has(activeTab) ? 'text-muted-foreground/30 cursor-not-allowed' : 'text-muted-foreground hover:bg-muted hover:text-red-500 hover:opacity-100'"
               title="Stop this group's functions"
               :disabled="!modifiedCategories.has(activeTab)"
            >
              <OctagonX class="size-4" />
            </button>
          </div>
        </div>

        <div class="flex-1 min-h-0 flex flex-col">
          <!-- Category Effects Manager (Steps · Motion · Texture) -->
          <CategoryEffectsManager
            auto-close
            ref="effectsManager"
            :active-tab="activeTab"
            :fixtures="getSelectedFixtures()"
          />

          <!-- Overlay Content (Faders) -->
          <ScrollArea v-show="!effectsManager || effectsManager.showsChannels" class="flex-1 min-h-0">
            <div class="p-4 space-y-4">
              <component :is="Before" />
              <FixturePropertiesChannelList
                :channel-sections="channelSections"
                :active-step="effectsManager?.activeChaserConfig?.activeEditStep ?? 0"
                @before-change="handleBeforeChange"
              />
              <component :is="Items" />
              <component :is="After" />
            </div>
          </ScrollArea>
        </div>
      </PmPanelSection>
      <!-- properties:after: below the category, scrolls on its own (at most ~half the panel) -->
      <div v-if="activeTab" class="shrink-0 max-h-[50%] overflow-y-auto border-t border-border p-4 empty:hidden" data-properties-after>
        <component :is="PanelAfter" />
      </div>
    </PmPanel>

    <!-- Main Right Icon Bar -->
    <FixturePropertiesTabBar
      :available-tabs="availableTabs as any"
      :modified-categories="modifiedCategories"
      :active-tab="activeTab"
      :stop-all-tooltip="stopAllTooltip"
      @toggle-tab="toggleTab"
      @stop-all-or-selected="stopAllOrSelected"
    />
  </div>
</template>

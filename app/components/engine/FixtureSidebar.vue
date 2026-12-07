<script setup lang="ts">
import { ref, computed, toRef, provide, watch } from 'vue';
import type { SceneNode, FixtureGroup } from '~/utils/engine/core/group';
import type { Fixture } from '~/utils/engine/core/fixture';
import FixtureSidebarNode from './FixtureSidebarNode.vue';
import PresetsSidebar from './PresetsSidebar.vue';
import SelectionInfoSection from './SelectionInfoSection.vue';
import type { ResolvedMove } from './composables/use-scene-tree-dnd';
import { useSceneDragStore } from '~/stores/scene-drag-store';
import { SCENE_LINK_ACTIONS } from './composables/scene-link-actions';
import { useKeepRowVisible } from './composables/use-keep-row-visible';
import { useDragAutoscroll } from './composables/use-drag-autoscroll';
import { useShortcuts } from './composables/use-shortcuts';
import { spacerStyle } from './fixture-sidebar-layout';
import { createSceneTree, postOrder, rowSelector, useListWindow } from './fixture-sidebar-tree';
import { initialTreeViewport, useTreeViewport } from './fixture-sidebar-viewport';
import { useHoverScroll, usePruneRowState, useRevealOriginal } from './fixture-sidebar-row-effects';
import { shortcutLabel } from '~/composables/use-shortcut-bindings';
import { Lightbulb, Plus, Spotlight, SquareFunction } from 'lucide-vue-next';
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarMenu,
  SidebarHeader,
} from '@/components/ui/sidebar';
import { Button } from '@/components/ui/button';
import PmPanel from '~/components/primitives/PmPanel.vue';
import ExtensionSlot from '~/components/extension-host/ExtensionSlot.vue';

const props = defineProps<{
  nodes: SceneNode[];
  selectedIds: Set<string | number>;
  fixtures: Fixture[];
}>();

const emit = defineEmits<{
  (e: 'select', id: string | number, mods: { range: boolean; toggle: boolean }): void;
  (e: 'group'): void;
  (e: 'ungroup', group: FixtureGroup): void;
  (e: 'zoomTo', node: SceneNode): void;
  (e: 'requestAddFixture'): void;
  (e: 'editType', node: SceneNode): void;
  (e: 'deleteNode', node: SceneNode): void;
  (e: 'moveNodes', move: ResolvedMove): void;
  (e: 'linkNodes', group: FixtureGroup, fixtures: Fixture[]): void;
  (e: 'removeLink', group: FixtureGroup, fixture: Fixture): void;
  (e: 'makePrimary', group: FixtureGroup, fixture: Fixture): void;
  (e: 'selectFixtures', ids: (string | number)[]): void;
  (e: 'openPropertiesTab', tab: string, isModifier?: boolean, effectId?: string): void;
}>();

const activeTab = ref<'fixtures' | 'presets' | null>('fixtures');

// Drag & drop of scene nodes (rows + 2D canvas share the store); drops bubble
// up as `moveNodes` so the workspace runs them through history.
const dnd = useSceneDragStore();
dnd.configure({
  rootNodes: () => props.nodes,
  selectedIds: () => props.selectedIds,
  onMove: move => emit('moveNodes', move),
  onLink: (group, fixtures) => emit('linkNodes', group, fixtures),
});

// Link rows (nested at any depth) reach the workspace through this.
provide(SCENE_LINK_ACTIONS, {
  removeLink: (group, fixture) => emit('removeLink', group, fixture),
  makePrimary: (group, fixture) => emit('makePrimary', group, fixture),
});

// ── Windowed scene tree ──────────────────────────────────────────────────
// Only rows in/near the viewport of the scroll container are mounted; the
// rest are replaced by spacers of the same height (fixture-sidebar-layout.ts).
const contentRef = ref<{ $el?: HTMLElement } | null>(null);
const contentEl = computed(() => contentRef.value?.$el ?? null);
const menuRef = ref<{ $el?: HTMLElement } | null>(null);
const menuEl = computed(() => menuRef.value?.$el ?? null);

const tree = createSceneTree({
  nodes: () => props.nodes,
  // `fixtures` (the store's flatFixtures) is a new array after every
  // structural change of the in-place mutated tree.
  revision: () => props.fixtures,
  dragged: () => dnd.dragged,
  container: () => contentEl.value,
  initialViewport: initialTreeViewport(),
});
const { scrollUnitsIntoView } = useTreeViewport(contentEl, menuEl, () => tree.layout.value.totalUnits, tree.viewport);

/** Mounted entries of the root list. */
const rootEntries = useListWindow(tree, () => null);

// The drag source row stays mounted until the drag ends (its dragend must fire).
watch(() => dnd.isDragging, (dragging) => {
  if (!dragging) tree.dragSource.value = null;
});

// Tree-wide row reactions (canvas hover scroll, "Show original", stale state).
useHoverScroll(tree, () => props.selectedIds, scrollUnitsIntoView);
useRevealOriginal(tree, () => props.nodes);
usePruneRowState(tree, () => props.nodes);

// F2 renames the selected rows (one listener for the whole tree). Active while
// the tree has rows, like the former per-row listeners.
useShortcuts([
  {
    id: 'design.renameFixture',
    enabled: () => activeTab.value !== null && props.nodes.length > 0,
    handler: () => {
      // Post-order (a group after its rows), the order the former per-row
      // listeners were mounted in: the last started rename takes the focus.
      for (const node of postOrder(tree.layout.value.visibleNodes)) {
        if (props.selectedIds.has(node.id)) tree.startEditing(node);
      }
    },
  },
]);

// ── Keep the selected row visible ─────────────────────────────────────────
// The selection section below the tree grows by a fixture-type-dependent
// amount after a click; scroll the list along so the clicked row stays visible.
/** Last row clicked in the tree (anchor); falls back to the first selected row. */
let lastClickedId: string | number | null = null;

useKeepRowVisible(contentEl, (el) => {
  let id = lastClickedId !== null && props.selectedIds.has(lastClickedId) ? lastClickedId : null;
  // First selected row in tree order (a row that is not mounted is out of view).
  if (id === null) id = tree.layout.value.visibleNodes.find(n => props.selectedIds.has(n.id))?.id ?? null;
  return id === null ? null : el.querySelector<HTMLElement>(rowSelector(id));
});

// Dragging a row near the list's top/bottom edge scrolls the list along.
useDragAutoscroll(contentEl, toRef(dnd, 'isDragging'));

/** Forwards a row click and remembers it as the scroll anchor. */
function onRowSelect(id: string | number, mods: { range: boolean; toggle: boolean }) {
  lastClickedId = id;
  emit('select', id, mods);
}

function toggleTab(tab: 'fixtures' | 'presets') {
  activeTab.value = activeTab.value === tab ? null : tab;
}

const presetsSidebarRef = ref<{
  quickSave: () => void,
  overwriteActivePreset: () => void,
  createPresetFromSelection: (selectedIds: Set<string | number>) => void,
  hasUnsaved: boolean,
  selectedPresetId: string | null
} | null>(null);

function quickSave() {
  presetsSidebarRef.value?.quickSave();
}

function overwriteActivePreset() {
  presetsSidebarRef.value?.overwriteActivePreset();
}

function createPresetFromSelection(selectedIds: Set<string | number>) {
  presetsSidebarRef.value?.createPresetFromSelection(selectedIds);
}

defineExpose({ quickSave, overwriteActivePreset, createPresetFromSelection, presetsSidebarRef });

// Selecting a group puts the group's id in selectedIds — not its fixtures'.
// A fixture counts as selected when it, an ancestor or a group it is linked
// into (or that group's ancestor) is selected, matching the canvases and the
// 3D viewport (`isCoveredBySelection`, here without per-fixture allocations).
const selectedFixtures = computed(() => {
  const sel = props.selectedIds;
  if (sel.size === 0) return [];
  /** True when `node` or one of its ancestors is selected. */
  const covered = (node: SceneNode): boolean => {
    for (let n: SceneNode | null = node; n; n = n.parent) if (sel.has(n.id)) return true;
    return false;
  };
  return props.fixtures.filter(f => covered(f) || f.linkedIn.some(covered));
});
</script>

<template>
  <div class="flex h-full border-r border-border bg-sidebar">
    <!-- Main Sidebar Panel -->
    <Sidebar
      v-if="activeTab !== null"
      class="w-64 border-r border-border bg-sidebar"
      collapsible="none"
    >
      <SidebarHeader class="h-12 flex flex-row items-center justify-between px-4 border-b border-border bg-sidebar">
        <span class="font-semibold text-xs tracking-wider uppercase text-muted-foreground">
          {{ activeTab === 'fixtures' ? 'Fixtures' : 'Changes' }}
        </span>

        <div class="flex items-center gap-1">
        <!-- Panel header extension slot (scene:header / presets:header) -->
        <ExtensionSlot :id="activeTab === 'fixtures' ? 'scene:header' : 'presets:header'" />
        <!-- Add Fixture button (only visible on fixtures tab) -->
        <Button
          v-if="activeTab === 'fixtures'"
          variant="ghost"
          size="icon"
          class="size-7 text-muted-foreground hover:text-foreground"
          :title="`Add Fixture (${shortcutLabel('design.addFixture') ?? 'no shortcut'})`"
          @click="emit('requestAddFixture')"
        >
          <Plus class="size-4" />
        </Button>
        </div>
      </SidebarHeader>

      <SidebarContent ref="contentRef" class="p-0 bg-sidebar overflow-y-auto">
        <!-- Fixtures tab: scene tree -->
        <!-- Empty space below the tree is a drop zone: moves nodes to the end of the scene root. -->
        <PmPanel
          id="scene"
          :as="SidebarGroup"
          :manual="['header']"
          v-show="activeTab === 'fixtures'"
          class="p-2 flex-1"
          @dragover="dnd.onDragOverRoot"
          @dragleave="dnd.onDragLeave"
          @drop="dnd.onDrop"
        >
          <SidebarMenu v-if="nodes.length > 0" ref="menuRef">
            <template v-for="entry in rootEntries" :key="entry.key">
              <li v-if="entry.kind === 'spacer'" aria-hidden="true" :style="spacerStyle(entry.units)" />
              <FixtureSidebarNode
                v-else-if="entry.kind === 'node'"
                :node="entry.node"
                :selected-ids="selectedIds"
                @select="onRowSelect"
                @group="emit('group')"
                @ungroup="g => emit('ungroup', g)"
                @zoom-to="(n: SceneNode) => emit('zoomTo', n)"
                @edit-type="(n: SceneNode) => emit('editType', n)"
                @delete="(n: SceneNode) => emit('deleteNode', n)"
              />
            </template>
          </SidebarMenu>
          <div v-else class="flex flex-col items-center justify-center h-32 gap-2 text-muted-foreground opacity-50">
            <Lightbulb class="size-8" />
            <p class="text-[10px] uppercase font-medium">No fixtures in scene</p>
          </div>
        </PmPanel>

        <!-- Presets tab -->
        <div v-show="activeTab === 'presets'" class="h-full overflow-hidden">
          <PresetsSidebar
            ref="presetsSidebarRef"
            :active="activeTab === 'presets'"
            :fixtures="fixtures"
            :nodes="nodes"
            @select-fixtures="ids => emit('selectFixtures', ids)"
            @open-properties-tab="(tab, isMod, effId) => emit('openPropertiesTab', tab, isMod, effId)"
          />
        </div>
      </SidebarContent>

      <!-- Selection Info Section (Fixed at bottom of fixtures tab) -->
      <SelectionInfoSection
        v-if="activeTab === 'fixtures'"
        :selected-fixtures="selectedFixtures"
        :selected-ids="selectedIds"
        :all-fixtures="fixtures"
      />
    </Sidebar>

    <!-- Activity Bar (Narrow) -->
    <div class="w-12 bg-background flex flex-col items-center py-4 gap-2 border-l border-border">
      <button
        class="p-2 rounded-md transition-colors"
        :class="activeTab === 'fixtures' ? 'bg-accent text-primary' : 'text-muted-foreground hover:text-foreground'"
        @click="toggleTab('fixtures')"
        title="Scene Fixtures"
      >
        <Spotlight class="size-5" />
      </button>
      <button
        class="p-2 rounded-md transition-colors"
        :class="activeTab === 'presets' ? 'bg-accent text-primary' : 'text-muted-foreground hover:text-foreground'"
        @click="toggleTab('presets')"
        title="Presets"
      >
        <SquareFunction class="size-5" />
      </button>
    </div>

  </div>
</template>

<style scoped>
:deep(.bg-sidebar) {
  background-color: transparent !important;
}
</style>

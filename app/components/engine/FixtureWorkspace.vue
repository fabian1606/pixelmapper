<script setup lang="ts">
import { ref, computed } from 'vue';
import { useEngineStore } from '~/stores/engine-store';
import { storeToRefs } from 'pinia';
import { useWorkspaceOperations } from './composables/use-workspace-operations';
import { usePresets } from './composables/use-presets';
import FixtureEditor from './FixtureEditor.vue';
import DeleteConfirmDialog from './DeleteConfirmDialog.vue';
import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';
import { isCoveredBySelection } from '~/utils/engine/scene-tree';
import { useHistory } from './composables/use-history';
import { useGlobalContextMenu, type ContextMenuItemOption } from '~/composables/useGlobalContextMenu';
import CanvasToolbar from './canvas-tools/CanvasToolbar.vue';
import { useCanvasEffectActions } from './canvas-tools/use-canvas-effect-actions';
import { shortcutLabel } from '~/composables/use-shortcut-bindings';
import { useCanvasViewStore } from '~/stores/canvas-view-store';
import { useViewFaceSync } from './composables/use-view-switch';
import ViewCube from './canvas-tools/ViewCube.vue';
import { Trash2, Lightbulb } from 'lucide-vue-next';

const engineStore = useEngineStore();
const { sceneNodes, selectedIds, flatFixtures } = storeToRefs(engineStore);
const engine = engineStore.engine;

// View faces: current face (UI state) and the rules that keep it valid
// (fallback to top, project reset, F1 follow-focus); installed once here.
const canvasView = useCanvasViewStore();
const { face: currentFace } = storeToRefs(canvasView);
const { visible: viewSwitchVisible } = useViewFaceSync();

const { 
  handleGroup, 
  handleUngroup, 
  handleUngroupSelected, 
  handleDeleteNodes,
  handleAlign
} = useWorkspaceOperations(sceneNodes, selectedIds, flatFixtures);

const { selectedPresetId, hasUnsavedChanges: presetHasUnsavedChanges } = usePresets();
// One-shot toolbar tools of the effect editor (Noise: added over the whole section).
const { handleOneShotTool } = useCanvasEffectActions();
const history = useHistory();

const hasUnsavedChanges = computed(() => {
  history.version.value; // Force reactivity hook based on undo/redo command execution
  void engineStore.channelValuesTick; // plain chaser configs: every channel value change
  // Only "any row?" matters here: no row labels, stops at the first difference.
  return presetHasUnsavedChanges(flatFixtures.value, engineStore.effects);
});

const hasSelectedGroup = computed(() => {
  let hasGroup = false;
  function findSelected(nodes: SceneNode[]) {
    for (const node of nodes) {
      if (node instanceof FixtureGroup && selectedIds.value.has(node.id)) {
        hasGroup = true;
      }
      if (node instanceof FixtureGroup) {
        findSelected(node.children);
      }
    }
  }
  findSelected(sceneNodes.value);
  return hasGroup;
});

const singleSelectedFixture = computed(() => {
  if (selectedIds.value.size !== 1) return null;
  const id = Array.from(selectedIds.value)[0];
  // The store's fixture index (first match, tracks the fixture list like the scan did).
  return (id !== undefined && engineStore.getFixtureById(id)) || null;
});

const canEditType = computed(() => !!singleSelectedFixture.value?.definition);

const deleteDialogOpen = ref(false);
const nodesPendingDelete = ref<SceneNode[]>([]);

function handleDeleteNode(node: SceneNode) {
  nodesPendingDelete.value = [node];
  deleteDialogOpen.value = true;
}

function handleDeleteSelected() {
  if (selectedIds.value.size === 0) return;

  const nodesToDelete: SceneNode[] = [];
  
  function findTopLevelSelected(nodes: SceneNode[]) {
    for (const node of nodes) {
      if (selectedIds.value.has(node.id)) {
        nodesToDelete.push(node);
      } else if (node instanceof FixtureGroup) {
        findTopLevelSelected(node.children);
      }
    }
  }
  
  findTopLevelSelected(sceneNodes.value);
  
  if (nodesToDelete.length === 0) return;

  nodesPendingDelete.value = nodesToDelete;
  deleteDialogOpen.value = true;
}

function confirmDelete() {
  handleDeleteNodes(nodesPendingDelete.value);
  nodesPendingDelete.value = [];
}

const emit = defineEmits<{
  (e: 'quick-save'): void,
  (e: 'overwrite-active-preset'): void,
  (e: 'create-preset-from-selection', ids: Set<string | number>): void,
  (e: 'bind-editor', editor: InstanceType<typeof FixtureEditor> | null): void,
  (e: 'edit-type', node: SceneNode): void
}>();

const { openMenu } = useGlobalContextMenu();
const fixtureEditor = ref<InstanceType<typeof FixtureEditor> | null>(null);

/** Fixtures that are selected themselves or sit inside a selected group. */
function selectedFixtures() {
  return flatFixtures.value.filter(f => isCoveredBySelection(f, selectedIds.value));
}

/** Starts/stops blinking the selected fixtures white (identify on the rig). */
function handleHighlightSelected() {
  engineStore.toggleHighlight(selectedFixtures());
}

function onWorkspaceContextMenu(e: MouseEvent) {
  const options: ContextMenuItemOption[] = [];

  if (selectedIds.value.size > 0) {
    options.push({
      label: 'Group Selection',
      shortcut: shortcutLabel('edit.group'),
      action: handleGroup,
    });

    options.push({
      label: engineStore.isHighlighted(selectedFixtures()) ? 'Stop Highlight' : 'Highlight (Blink White)',
      icon: Lightbulb,
      action: handleHighlightSelected,
    });

    if (hasSelectedGroup.value) {
      options.push({
        label: 'Ungroup',
        shortcut: shortcutLabel('edit.ungroup'),
        action: handleUngroupSelected,
      });
    }

    if (canEditType.value) {
      options.push({ isSeparator: true });
      options.push({
        label: 'Edit Fixture Type',
        action: () => emit('edit-type', singleSelectedFixture.value!),
      });
    }

    options.push({ isSeparator: true });
  }

  if (hasUnsavedChanges.value) {
    options.push({
      label: 'Create Preset',
      shortcut: shortcutLabel('design.savePreset'),
      action: () => emit('quick-save'),
    });
  }

  if (selectedIds.value.size > 0) {
    options.push({
      label: 'Create Preset from Selection',
      action: () => emit('create-preset-from-selection', selectedIds.value),
    });
  }

  if (selectedPresetId.value && hasUnsavedChanges.value) {
    options.push({
      label: 'Overwrite Active Preset',
      shortcut: shortcutLabel('design.overwritePreset'),
      action: () => emit('overwrite-active-preset'),
    });
  }

  if (selectedIds.value.size > 0) {
    options.push({ isSeparator: true });
    options.push({
      label: 'Delete',
      variant: 'destructive',
      icon: Trash2,
      shortcut: shortcutLabel('edit.delete'),
      action: handleDeleteSelected,
    });
  }

  if (options.length > 0) {
    openMenu(e, options);
  }
}

// Expose editor upwards so index.vue can trigger zoomTo
defineExpose({
  zoomTo: (node: SceneNode) => fixtureEditor.value?.zoomTo(node)
});
</script>

<template>
  <div class="flex-1 relative">
    
    <!-- Canvas toolbar (plan §4.3, 4A): tab tools while the panel shows a category, alignment tools otherwise -->
    <CanvasToolbar
      :selection-count="selectedIds.size"
      @align="handleAlign"
      @one-shot="handleOneShotTool"
    />

    <FixtureEditor
      ref="fixtureEditor"
      v-model:selected-ids="selectedIds"
      :fixtures="flatFixtures"
      style="border-radius: 0;"
      class="w-full h-full"
      @delete-fixture="handleDeleteNode"
      @delete-selected="handleDeleteSelected"
      @group="handleGroup"
      @ungroup="handleUngroup"
      @contextmenu.prevent="onWorkspaceContextMenu"
    />

    <!-- View cube (view faces plan, Phase 6): only while a face other than top adds something -->
    <ViewCube
      v-if="viewSwitchVisible"
      :face="currentFace"
      @select="canvasView.setFace"
    />

    <DeleteConfirmDialog
      v-model:open="deleteDialogOpen"
      :node-name="nodesPendingDelete[0]?.name || ''"
      :count="nodesPendingDelete.length"
      @confirm="confirmDelete"
    />
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';
import { Fixture } from '~/utils/engine/core/fixture';
import { ChevronRight, ChevronDown, Spotlight } from 'lucide-vue-next';
import { useHistory } from '~/components/engine/composables/use-history';
import { shortcutLabel } from '~/composables/use-shortcut-bindings';
import { RenameNodeCommand } from '~/components/engine/commands/rename-command';
import {
  SidebarMenuItem,
  SidebarMenuButton,
  SidebarMenuSub,
} from '@/components/ui/sidebar';
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from '@/components/ui/collapsible';
import { useGlobalContextMenu, type ContextMenuItemOption } from '~/composables/useGlobalContextMenu';
import { Trash2, Lightbulb } from 'lucide-vue-next';
import { isAdditiveModifier } from '~/utils/engine/selection-logic';
import PmListItem from '~/components/primitives/PmListItem.vue';
import { provideScope } from '~/composables/extensions/provide-scope';
import { fixtureView } from '~/utils/extensions/scope-views';
import { useScopeSnapshot } from '~/composables/extensions/use-scope';
import { useCanvasHoverStore } from '~/stores/canvas-hover-store';
import { useEngineStore } from '~/stores/engine-store';
import { useSceneDragStore } from '~/stores/scene-drag-store';
import FixtureSidebarLinkRow from './FixtureSidebarLinkRow.vue';
import { spacerStyle } from './fixture-sidebar-layout';
import { useListWindow, useSceneTree } from './fixture-sidebar-tree';

/**
 * One row of the fixture sidebar's scene tree (fixture or group). Only rows
 * in/near the viewport are mounted (see `fixture-sidebar-tree.ts`); state
 * that must survive scrolling (expansion, rename, flash) and the tree-wide
 * listeners (F2, canvas-hover scroll, "Show original") live in the tree.
 */
const props = defineProps<{
  node: SceneNode;
  selectedIds: Set<string | number>;
}>();

const emit = defineEmits<{
  (e: 'select', id: string | number, mods: { range: boolean; toggle: boolean }): void;
  (e: 'group'): void;
  (e: 'ungroup', group: FixtureGroup): void;
  (e: 'zoomTo', node: SceneNode): void;
  (e: 'editType', node: SceneNode): void;
  (e: 'delete', node: SceneNode): void;
}>();

const history = useHistory();
const tree = useSceneTree();

const isGroup = computed(() => props.node instanceof FixtureGroup);
const isSelected = computed(() => props.selectedIds.has(props.node.id));

// Extension scope: fixture rows expose their fixture; group rows shadow any
// outer fixture scope with `undefined`.
const fixtureScope = provideScope('fixture', () => (isGroup.value ? undefined : fixtureView(props.node as Fixture)));
/** Scopes captured when opening the context menu (slot `context-menu/fixture|group:items`). */
const scopeSnapshot = useScopeSnapshot({ fixture: fixtureScope });

// Canvas hover: the row of the fixture under the 2D-canvas pointer gets its own
// highlight, so a single member stays identifiable while its group is selected.
// (Scrolling it into view is done tree-wide, see useHoverScroll.)
const canvasHover = useCanvasHoverStore();
// Selected rows normally skip it (already highlighted) — except for the swap
// partner during a swap drag, whose fixtures are usually all selected.
const isCanvasHovered = computed(() =>
  !isGroup.value
  && (!isSelected.value || canvasHover.isSwapTarget)
  && canvasHover.hoveredFixtureId === String(props.node.id),
);

/** Expansion lives on the group (`FixtureGroup.expanded`), tracked by the tree. */
const isExpanded = computed({
  get: () => (isGroup.value ? tree.isExpanded(props.node as FixtureGroup) : false),
  set: (open: boolean) => {
    if (isGroup.value) tree.setExpanded(props.node as FixtureGroup, open);
  },
});

/** Mounted children + link rows of an expanded group (windowed). */
const childEntries = useListWindow(tree, () => props.node as FixtureGroup, () => isGroup.value && isExpanded.value);

/** Flashing after "Show original" (see useRevealOriginal). */
const isFlashing = computed(() => tree.flashing.value.has(props.node));

// ── Inline rename (state in the tree, so it survives scrolling) ────────────
const editState = computed(() => tree.editing.value.get(props.node));
const isEditing = computed(() => editState.value !== undefined);
/** Draft name bound to the input. */
const editName = computed({
  get: () => editState.value?.name ?? '',
  set: (name: string) => { if (editState.value) editState.value.name = name; },
});

function handleSelect(e: MouseEvent) {
  // Shift → range-select between the anchor and this node; Ctrl/Cmd → toggle
  // (same additive rule the 2D/3D canvases use, via selection-logic).
  emit('select', props.node.id, { range: e.shiftKey, toggle: isAdditiveModifier(e) });
}

/** Starts the inline rename (the tree focuses the input after a short delay). */
function startEditing() {
  tree.startEditing(props.node);
}

function saveRename() {
  if (!isEditing.value) return;
  const newName = editName.value.trim();
  if (newName && newName !== props.node.name) {
    history.execute(new RenameNodeCommand(props.node, newName));
  }
  tree.stopEditing(props.node);
}

// Guard: ignore blur events that fire within 300ms of startEditing (context menu close side-effect)
function onInputBlur() {
  if (Date.now() - (editState.value?.start ?? 0) < 300) return;
  saveRename();
}

function cancelEditing() {
  tree.stopEditing(props.node);
}

// Keyboard focus keeps the row mounted while it is scrolled out.
function onFocusIn() {
  tree.focused.value = props.node;
}

function onFocusOut(e: FocusEvent) {
  const row = e.currentTarget as HTMLElement | null;
  if (row && e.relatedTarget instanceof Node && row.contains(e.relatedTarget)) return;
  if (tree.focused.value === props.node) tree.focused.value = null;
}

const { openMenu } = useGlobalContextMenu();

/** Fixtures the row stands for (a group: all members, linked ones included). */
function collectFixtures(node: SceneNode): Fixture[] {
  if (node instanceof FixtureGroup) return node.getAllFixtures();
  return [node as Fixture];
}

const engineStore = useEngineStore();

/** Starts/stops blinking this node's fixtures white (identify on the rig). */
function handleHighlight() {
  engineStore.toggleHighlight(collectFixtures(props.node));
}

function onContextMenu(e: MouseEvent) {
  const options: ContextMenuItemOption[] = [
    {
      label: 'Center Item',
      action: () => emit('zoomTo', props.node),
    },
    {
      label: 'Group Selection',
      shortcut: shortcutLabel('edit.group'),
      action: () => emit('group'),
    },
  ];

  if (isGroup.value) {
    options.push({
      label: 'Ungroup',
      shortcut: shortcutLabel('edit.ungroup'),
      action: () => emit('ungroup', props.node as FixtureGroup),
    });
  }

  options.push({
    label: 'Rename',
    shortcut: shortcutLabel('design.renameFixture'),
    action: () => startEditing(),
  });

  options.push({
    label: engineStore.isHighlighted(collectFixtures(props.node)) ? 'Stop Highlight' : 'Highlight (Blink White)',
    icon: Lightbulb,
    action: handleHighlight,
  });

  if (!isGroup.value && (props.node as Fixture).definition) {
    options.push({ isSeparator: true });
    options.push({
      label: 'Edit Fixture Type',
      action: () => emit('editType', props.node),
    });
  }

  options.push({ isSeparator: true });
  options.push({
    label: 'Delete',
    variant: 'destructive',
    icon: Trash2,
    shortcut: shortcutLabel('edit.delete'),
    action: () => emit('delete', props.node),
  });

  openMenu(e, options, { id: isGroup.value ? 'group' : 'fixture', scopes: scopeSnapshot.value });
}

// ── Drag & drop (reparent / reorder in the scene tree) ─────────────────────
// The target group is highlighted here (row + children) and in the 2D canvas
// (FixtureEditor); rows additionally show before/after lines.
const dnd = useSceneDragStore();
const isDragged = computed(() => tree.draggedSet.value.has(props.node));
const dropPosition = computed(() => dnd.dropPositionFor(props.node));
const isDropGroup = computed(() => dnd.dropGroup === props.node);

function onDragStart(e: DragEvent) {
  if (isEditing.value) return;
  // Keep this row mounted while dragging: its dragend must still fire.
  tree.dragSource.value = props.node;
  dnd.onDragStart(e, props.node);
}

function onDragOver(e: DragEvent) {
  dnd.onDragOverRow(e, props.node, isExpanded.value);
}

function onDrop(e: DragEvent) {
  const target = dnd.onDrop(e);
  // Open the group a node was dropped into so the result is visible.
  if (target?.node === props.node && target.position === 'inside') isExpanded.value = true;
}

/** Row classes: dimmed while dragged. */
const dndClass = computed(() => ['relative', isDragged.value && 'opacity-50']);
</script>

<template>
  <!-- ─── Fixture (leaf) node ─────────────────────────────────────────────── -->
  <PmListItem v-if="!isGroup" id="fixture" :as="SidebarMenuItem" :manual="['badges', 'actions']" v-slot="{ Badges, Actions }">
    <SidebarMenuButton
      :is-active="isSelected"
      :class="[dndClass, isCanvasHovered && (isSelected ? 'bg-muted-foreground/30!' : 'bg-muted-foreground/15'), isFlashing && 'ring-2 ring-primary transition-shadow']"
      :draggable="!isEditing"
      :data-scene-node-id="String(node.id)"
      @click="handleSelect"
      @contextmenu.prevent="onContextMenu"
      @dragstart="onDragStart"
      @dragover="onDragOver"
      @drop="onDrop"
      @dragend="dnd.onDragEnd()"
      @focusin="onFocusIn"
      @focusout="onFocusOut"
    >
      <span v-if="dropPosition === 'before'" class="pointer-events-none absolute inset-x-1 top-0 h-0.5 rounded bg-primary" />
      <span v-else-if="dropPosition === 'after'" class="pointer-events-none absolute inset-x-1 bottom-0 h-0.5 rounded bg-primary" />
      <Spotlight class="w-4 h-4 mr-2" @dblclick.stop="emit('zoomTo', node)" />
      <input
        v-if="isEditing"
        v-model="editName"
        data-scene-rename
        class="bg-background border border-primary rounded px-1 w-full text-sm outline-none"
        @keydown.enter="saveRename"
        @keydown.esc="cancelEditing"
        @blur="onInputBlur"
        @click.stop
      />
      <span v-else class="min-w-0 flex-1 overflow-x-auto whitespace-nowrap [scrollbar-width:none] [&::-webkit-scrollbar]:hidden" :title="node.name" @dblclick="startEditing">{{ node.name }}</span>
      <span class="ml-auto flex shrink-0 items-center gap-1 empty:hidden"><component :is="Badges" /><component :is="Actions" /></span>
    </SidebarMenuButton>
  </PmListItem>

  <!-- ─── Group (collapsible) node ─────────────────────────────────────────── -->
  <Collapsible v-else v-model:open="isExpanded" as-child>
    <PmListItem
      id="group"
      :as="SidebarMenuItem"
      :manual="['badges', 'actions']"
      :class="['rounded-md transition-colors', isDropGroup && 'bg-primary/10 ring-1 ring-primary/50']"
      v-slot="{ Badges, Actions }"
    >
      <SidebarMenuButton
        :is-active="isSelected"
        :class="dndClass"
        :draggable="!isEditing"
      :data-scene-node-id="String(node.id)"
        @click="handleSelect"
        @contextmenu.prevent="onContextMenu"
        @dragstart="onDragStart"
        @dragover="onDragOver"
        @drop="onDrop"
        @dragend="dnd.onDragEnd()"
        @focusin="onFocusIn"
        @focusout="onFocusOut"
      >
        <span v-if="dropPosition === 'before'" class="pointer-events-none absolute inset-x-1 top-0 h-0.5 rounded bg-primary" />
        <span v-else-if="dropPosition === 'after'" class="pointer-events-none absolute inset-x-1 bottom-0 h-0.5 rounded bg-primary" />
        <CollapsibleTrigger as-child>
          <button class="mr-1 hover:bg-accent rounded p-0.5" @click.stop @dblclick.stop="emit('zoomTo', node)">
            <ChevronDown v-if="isExpanded" class="w-3 h-3" />
            <ChevronRight v-else class="w-3 h-3" />
          </button>
        </CollapsibleTrigger>
        <input
          v-if="isEditing"
          v-model="editName"
          data-scene-rename
          class="bg-background border border-primary rounded px-1 w-full text-sm outline-none"
          @keydown.enter="saveRename"
          @keydown.esc="cancelEditing"
          @blur="saveRename"
          @click.stop
        />
        <span v-else class="min-w-0 flex-1 overflow-x-auto whitespace-nowrap [scrollbar-width:none] [&::-webkit-scrollbar]:hidden" :title="node.name" @dblclick="startEditing">{{ node.name }}</span>
        <span class="ml-auto flex shrink-0 items-center gap-1 empty:hidden"><component :is="Badges" /><component :is="Actions" /></span>
      </SidebarMenuButton>

      <CollapsibleContent>
        <SidebarMenuSub class="ml-4 border-l border-border pl-2">
          <!-- Recursive render, windowed: rows in/near the viewport + spacers -->
          <template v-for="entry in childEntries" :key="entry.key">
            <li v-if="entry.kind === 'spacer'" aria-hidden="true" :style="spacerStyle(entry.units)" />
            <FixtureSidebarNode
              v-else-if="entry.kind === 'node'"
              :node="entry.node"
              :selected-ids="selectedIds"
              @select="(id, mods) => emit('select', id, mods)"
              @group="emit('group')"
              @ungroup="g => emit('ungroup', g)"
              @zoom-to="(n: SceneNode) => emit('zoomTo', n)"
              @edit-type="(n: SceneNode) => emit('editType', n)"
              @delete="(n: SceneNode) => emit('delete', n)"
            />
            <!-- Linked members (primary group elsewhere), after the real children -->
            <FixtureSidebarLinkRow
              v-else
              :fixture="entry.fixture"
              :group="node as FixtureGroup"
              :selected-ids="selectedIds"
              @select="(id, mods) => emit('select', id, mods)"
            />
          </template>
        </SidebarMenuSub>
      </CollapsibleContent>
    </PmListItem>
  </Collapsible>
</template>

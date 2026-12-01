<script setup lang="ts">
/**
 * Sidebar row of a *linked* group member (see `FixtureGroup.links`): the
 * fixture lives in another (primary) group and is only referenced here.
 *
 * - Click selects the fixture itself (selection is id-based, so its real row
 *   lights up too).
 * - The link icon reveals the original row (expands its groups, scrolls,
 *   flashes).
 * - Right-click: Make Primary / Remove from Group / Highlight.
 *
 * Mounted only while in/near the viewport (windowed tree, see
 * `fixture-sidebar-tree.ts`); keyboard focus keeps it mounted.
 */
import { computed, inject } from 'vue';
import type { FixtureGroup } from '~/utils/engine/core/group';
import type { Fixture } from '~/utils/engine/core/fixture';
import { useEngineStore } from '~/stores/engine-store';
import { isAdditiveModifier } from '~/utils/engine/selection-logic';
import { useGlobalContextMenu, type ContextMenuItemOption } from '~/composables/useGlobalContextMenu';
import { useSidebarReveal } from './composables/use-sidebar-reveal';
import { SCENE_LINK_ACTIONS } from './composables/scene-link-actions';
import { useSceneTree } from './fixture-sidebar-tree';
import { SidebarMenuItem, SidebarMenuButton } from '@/components/ui/sidebar';
import { Lightbulb, Link as LinkIcon } from 'lucide-vue-next';

const props = defineProps<{
  fixture: Fixture;
  group: FixtureGroup;
  selectedIds: Set<string | number>;
}>();

const emit = defineEmits<{
  (e: 'select', id: string | number, mods: { range: boolean; toggle: boolean }): void;
}>();

const engineStore = useEngineStore();
const { reveal } = useSidebarReveal();
const { openMenu } = useGlobalContextMenu();
const actions = inject(SCENE_LINK_ACTIONS, null);
const tree = useSceneTree();

const isSelected = computed(() => props.selectedIds.has(props.fixture.id));
/** Name of the primary group, shown in the tooltip. */
const primaryName = computed(() => props.fixture.parent?.name ?? 'Scene root');

function handleSelect(e: MouseEvent) {
  emit('select', props.fixture.id, { range: e.shiftKey, toggle: isAdditiveModifier(e) });
}

/** True when the tree's focused row is this link row. */
function isFocusedRow(): boolean {
  const row = tree.focused.value;
  return !!row && 'fixture' in row && row.fixture === props.fixture && row.group === props.group;
}

// Keyboard focus keeps the row mounted while it is scrolled out.
function onFocusIn() {
  if (!isFocusedRow()) tree.focused.value = { group: props.group, fixture: props.fixture };
}

function onFocusOut(e: FocusEvent) {
  const row = e.currentTarget as HTMLElement | null;
  if (row && e.relatedTarget instanceof Node && row.contains(e.relatedTarget)) return;
  if (isFocusedRow()) tree.focused.value = null;
}

function onContextMenu(e: MouseEvent) {
  const options: ContextMenuItemOption[] = [
    { label: 'Show Original', action: () => reveal(props.fixture) },
    { label: 'Make Primary Group', action: () => actions?.makePrimary(props.group, props.fixture) },
    {
      label: engineStore.isHighlighted([props.fixture]) ? 'Stop Highlight' : 'Highlight (Blink White)',
      icon: Lightbulb,
      action: () => engineStore.toggleHighlight([props.fixture]),
    },
    { isSeparator: true },
    { label: 'Remove from Group', variant: 'destructive', action: () => actions?.removeLink(props.group, props.fixture) },
  ];
  openMenu(e, options);
}
</script>

<template>
  <SidebarMenuItem>
    <SidebarMenuButton
      :is-active="isSelected"
      :data-scene-link-id="String(fixture.id)"
      :title="`Linked — primary group: ${primaryName}`"
      @click="handleSelect"
      @contextmenu.prevent="onContextMenu"
      @focusin="onFocusIn"
      @focusout="onFocusOut"
    >
      <button
        class="mr-2 -ml-0.5 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        title="Show original"
        @click.stop="reveal(fixture)"
      >
        <LinkIcon class="w-3.5 h-3.5" />
      </button>
      <span class="truncate text-muted-foreground">{{ fixture.name }}</span>
    </SidebarMenuButton>
  </SidebarMenuItem>
</template>

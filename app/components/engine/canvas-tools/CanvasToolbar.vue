<script setup lang="ts">
/**
 * Floating canvas toolbar (plan §4.3, approved variant 4A). Same position,
 * size and look as the former alignment toolbar; only the content changes:
 * - The panel shows a category → the active tab's tools (Select, separator,
 *   tab tools), fixed width, the active tool in primary yellow. A tool stays
 *   armed until it created an element (rule 14); one-shot tools (Noise) add
 *   their element right away.
 * - Otherwise → the alignment tools as before (multi-selection only).
 *
 * `data-overlay-root` keeps clicks here from closing the properties panel
 * (its outside-click handler ignores floating overlays).
 */
import { computed } from 'vue';
import { storeToRefs } from 'pinia';
import { useEffectEditorStore } from '~/stores/effect-editor-store';
import type { ToolId } from '~/utils/effects/editor-state';
import { useEffectFaceMatch } from '~/components/engine/composables/use-view-switch';
import { canvasToolbarMode } from './canvas-gating';
import { TAB_TOOLS, TOOLBAR_WIDTH_PX, type ToolDef } from './tool-defs';
import { Button } from '@/components/ui/button';
import {
  AlignHorizontalDistributeCenter,
  AlignVerticalDistributeCenter,
  AlignCenterHorizontal,
  AlignCenterVertical,
  LayoutGrid,
} from 'lucide-vue-next';

/** Alignment actions of `useWorkspaceOperations().handleAlign`. */
export type AlignAction = 'distribute-x' | 'distribute-y' | 'center-x' | 'center-y' | 'smart-grid';

const props = defineProps<{
  /** Number of selected scene nodes (the alignment tools need two or more). */
  selectionCount: number;
}>();

const emit = defineEmits<{
  (e: 'align', action: AlignAction): void;
  /** A one-shot tool was used (e.g. Noise): the parent adds the element. */
  (e: 'one-shot', layer: 'texture', tool: ToolId): void;
}>();

const editor = useEffectEditorStore();
const { state, activeTab, activeTool } = storeToRefs(editor);

/** Whether the focused effect computes in the face the canvas shows (view faces). */
const faceMatches = useEffectFaceMatch();

/** Which content the bar shows (no effect tools in another face than the effect's). */
const mode = computed(() => canvasToolbarMode(state.value, faceMatches.value));

/** Tools of the active tab. */
const tools = computed<ToolDef[]>(() => TAB_TOOLS[activeTab.value] as ToolDef[]);

/** Whether the bar is shown at all. */
const visible = computed(() => mode.value === 'effect' || props.selectionCount > 1);

/** Activates a tool, or runs a one-shot tool (rule 14). */
function pick(tool: ToolDef) {
  const layer = activeTab.value;
  if (tool.oneShot && layer === 'texture') {
    emit('one-shot', layer, tool.id);
    return;
  }
  editor.setTool(layer, tool.id as never);
}

/** Alignment button definitions (unchanged from the former toolbar). */
const ALIGN_LEFT = [
  { action: 'center-x', title: 'Align Center X', icon: AlignCenterVertical },
  { action: 'center-y', title: 'Align Center Y', icon: AlignCenterHorizontal },
] as const;
const ALIGN_MIDDLE = [
  { action: 'distribute-x', title: 'Distribute Horizontally', icon: AlignHorizontalDistributeCenter },
  { action: 'distribute-y', title: 'Distribute Vertically', icon: AlignVerticalDistributeCenter },
] as const;
</script>

<template>
  <div
    v-if="visible"
    data-overlay-root
    data-canvas-toolbar
    class="absolute top-4 left-1/2 -translate-x-1/2 z-10 flex items-center gap-1 p-1 rounded-md bg-background/80 backdrop-blur border border-border shadow-sm"
    :class="mode === 'effect' ? 'justify-center' : ''"
    :style="mode === 'effect' ? { width: `${TOOLBAR_WIDTH_PX}px` } : undefined"
  >
    <!-- Effect editor: tools of the active tab -->
    <template v-if="mode === 'effect'">
      <template v-for="(tool, i) in tools" :key="tool.id">
        <Button
          variant="ghost"
          size="icon"
          class="h-7 w-7"
          :class="tool.id === activeTool ? 'bg-muted text-primary hover:text-primary' : 'text-muted-foreground hover:text-foreground'"
          :title="tool.tooltip"
          :aria-label="tool.label"
          :aria-pressed="tool.id === activeTool"
          :data-tool="tool.id"
          @click="pick(tool)"
        >
          <component :is="tool.icon" class="size-4" />
        </Button>
        <div v-if="i === 0 && tools.length > 1" class="w-px h-4 bg-border mx-1"></div>
      </template>
    </template>

    <!-- No effect shown: alignment tools as before -->
    <template v-else>
      <Button v-for="b in ALIGN_LEFT" :key="b.action" variant="ghost" size="icon" class="h-7 w-7 text-muted-foreground hover:text-foreground" :title="b.title" @click="emit('align', b.action)">
        <component :is="b.icon" class="size-4" />
      </Button>
      <div class="w-px h-4 bg-border mx-1"></div>
      <Button v-for="b in ALIGN_MIDDLE" :key="b.action" variant="ghost" size="icon" class="h-7 w-7 text-muted-foreground hover:text-foreground" :title="b.title" @click="emit('align', b.action)">
        <component :is="b.icon" class="size-4" />
      </Button>
      <div class="w-px h-4 bg-border mx-1"></div>
      <Button variant="ghost" size="icon" class="h-7 w-7 text-muted-foreground hover:text-foreground" title="Smart Grid" @click="emit('align', 'smart-grid')">
        <LayoutGrid class="size-4" />
      </Button>
    </template>
  </div>
</template>

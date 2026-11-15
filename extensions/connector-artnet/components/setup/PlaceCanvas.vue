<script setup lang="ts">
/**
 * Canvas of the Place tab: the editor's canvas (host view `sceneCanvas`)
 * with two tools at the top centre and the device line (hint) in the
 * bottom-left corner.
 *
 * - **Select** (V) — "which fixture is the blinking device?": a click
 *   places it. Every state is the same ring, only the colour differs:
 *   the fixture the device is placed on — **yellow** (and it blinks with
 *   the device); fixtures that can be it — **white**; the ones already
 *   taken by another device — **white + check badge** (still pickable, the
 *   device then moves there); everything else is **greyed out**.
 * - **Move** (M) — arrange: the editor's select / move / rotate / swap
 *   tools; clicks don't place, no marks, nothing greyed out.
 *
 * Right-click (both tools): on a fixture with a device → **Unlink**; on
 * empty canvas while a device blinks → **Add as new fixture here**.
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useHostView, type FixtureId, type SceneCanvasContext, type SceneCanvasFeatures } from '@pixelmapper/extension-api';
import type { PlaceSession } from '../../devices/setup/use-place-session';
import type { MenuItem } from './menu';
import SetupContextMenu from './SetupContextMenu.vue';

const props = defineProps<{
  session: PlaceSession;
  /** Line at the top. */
  hint: string;
}>();

const SceneCanvas = useHostView('sceneCanvas');

type Tool = 'select' | 'move';
const TOOLS: { id: Tool; label: string; key: string; icon: string }[] = [
  // Pointer arrow / four-way move arrows (24×24 strokes).
  { id: 'select', label: 'Select', key: 'V', icon: 'M5 3l14 8-6 1.5L10 19z' },
  { id: 'move', label: 'Move', key: 'M', icon: 'M12 3v18M3 12h18M12 3l-3 3M12 3l3 3M12 21l-3-3M12 21l3-3M3 12l3-3M3 12l3 3M21 12l-3-3M21 12l-3 3' },
];
const tool = ref<Tool>('select');

/** Move tool: the editor's arranging tools. Select tool: look only, a click picks. Names always shown in both. */
const SELECT_FEATURES: Partial<SceneCanvasFeatures> = { labels: 'always' };
const MOVE_FEATURES: Partial<SceneCanvasFeatures> = { ...SELECT_FEATURES, selection: 'multi', move: true, rotate: true, swap: true };
const features = computed(() => (tool.value === 'move' ? MOVE_FEATURES : SELECT_FEATURES));

/** Select tool: no selection outline — the yellow ring of the marks shows the current fixture. */
const NO_SELECTION: ReadonlySet<FixtureId> = new Set();
/** Move tool selection, starting at the placed fixture. */
const moveSelection = ref(new Set<FixtureId>());
watch([() => props.session.current.value, tool], ([id]) => { moveSelection.value = new Set(id !== null ? [id] : []); }, { immediate: true });

/** Selection changes of the Move tool's canvas. */
function onSelection(ids: Set<FixtureId>) {
  if (tool.value === 'move') moveSelection.value = ids;
}
/** A device blinks (marks and greying only then, and only in Select). */
const picking = computed(() => tool.value === 'select' && !!props.session.selected.value);
/** The placed fixture blinks with the device (both tools). */
const highlight = computed(() => (props.session.current.value !== null ? [props.session.current.value] : []));
const dimmed = (id: FixtureId) => picking.value && !props.session.canTake(id);
/** Same ring for all: yellow on the device's fixture, white on candidates (+ badge when another device is on it). */
function marks(id: FixtureId): 'available' | 'taken' | 'current' | null {
  if (!picking.value) return null;
  if (id === props.session.current.value) return 'current';
  if (!props.session.canTake(id)) return null;
  return props.session.deviceOn(id) !== null ? 'taken' : 'available';
}

// ── Right-click menu ───────────────────────────
const menu = ref<{ items: MenuItem[]; x: number; y: number } | null>(null);
/** Actions for a right-click target; no menu when there is nothing to do. */
function onContext(target: SceneCanvasContext) {
  const s = props.session;
  const items: MenuItem[] = [];
  if (target.id !== null && s.deviceOn(target.id) !== null) {
    const id = target.id;
    items.push({ label: 'Unlink', action: () => s.unlink(id) });
  }
  const uid = s.selected.value;
  if (target.id === null && uid) {
    items.push({ label: 'Add as new fixture here', action: () => void s.addAsNew(uid, target.position) });
  }
  menu.value = items.length ? { items, x: target.clientX, y: target.clientY } : null;
}

/** V / M switch the tool, unless an input has the focus. */
function onKeydown(event: KeyboardEvent) {
  const target = event.target as HTMLElement | null;
  if (event.metaKey || event.ctrlKey || event.altKey || (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
  const next = TOOLS.find(t => t.key.toLowerCase() === event.key.toLowerCase());
  if (next) tool.value = next.id;
}
onMounted(() => window.addEventListener('keydown', onKeydown));
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown));
</script>

<template>
  <div class="relative min-h-0" data-place-canvas>
    <template v-if="SceneCanvas">
      <!-- One instance for both tools (camera and renderer stay); props follow the tool. -->
      <component
        :is="SceneCanvas"
        :features="features"
        :selected-ids="tool === 'move' ? moveSelection : NO_SELECTION"
        :pickable="tool === 'select' ? session.canTake : undefined"
        :dimmed="dimmed"
        :marks="marks"
        :highlight="highlight"
        @update:selected-ids="onSelection"
        @pick="session.pick"
        @context="onContext"
      />
    </template>
    <p v-else class="p-4 text-xs text-muted-foreground">The canvas is not available in this app.</p>

    <!-- Tools -->
    <div class="absolute left-1/2 top-3 flex -translate-x-1/2 items-center gap-0.5 rounded-lg border border-border bg-background/90 p-0.5 shadow-sm" role="toolbar" aria-label="Canvas tools">
      <button
        v-for="t in TOOLS"
        :key="t.id"
        type="button"
        class="grid size-7 place-items-center rounded-md transition-colors"
        :class="tool === t.id ? 'bg-accent text-foreground' : 'text-muted-foreground hover:text-foreground'"
        :title="`${t.label} (${t.key})`"
        :aria-pressed="tool === t.id"
        :data-place-tool="t.id"
        @click="tool = t.id"
      >
        <svg class="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path :d="t.icon" /></svg>
      </button>
    </div>

    <!-- Device line -->
    <p class="pointer-events-none absolute bottom-3 left-3 max-w-[calc(100%-1.5rem)] truncate rounded-md bg-background/90 px-2.5 py-1.5 text-xs text-muted-foreground shadow-sm" data-setup-hint>
      {{ tool === 'move' ? 'Arrange the fixtures · switch to Select (V) to place' : hint }}
    </p>
    <SetupContextMenu v-if="menu" :items="menu.items" :x="menu.x" :y="menu.y" @close="menu = null" />
  </div>
</template>

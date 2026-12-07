<script setup lang="ts">
defineOptions({ inheritAttrs: false });
import { ref, computed, watch, watchEffect, onMounted, onBeforeUnmount, toRaw } from 'vue';
import { storeToRefs } from 'pinia';
import type { Fixture } from '~/utils/engine/core/fixture';
import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';
import FixtureCanvas from './FixtureCanvas.vue';
import { useCamera } from './composables/use-camera';
import { useFaceCamera } from './composables/use-face-camera';
import { useCanvasViewStore } from '~/stores/canvas-view-store';
import { faceCenter, faceFitPoints } from '~/utils/views/face-fit-points';
import { useSelection } from './composables/use-selection';
import { useSwapHandles } from './composables/use-swap-handles';
import { useCanvasSceneDrop } from './composables/use-canvas-scene-drop';
import { useHistory } from './composables/use-history';
import { useEngineStore } from '~/stores/engine-store';
import { createFixtureListLookup } from '~/utils/engine/live-fixture-lookup';
import { MoveFixtureCommand } from './commands/move-fixture-command';
import { RotateFixtureCommand } from './commands/rotate-fixture-command';
import { SetFixtureKindConfigCommand } from './commands/set-fixture-kind-config-command';
import { inject } from 'vue';
import type { EffectEngine } from '~/utils/engine/engine';
import { useLiveBusStore } from '~/stores/live-bus-store';
import { userColor } from '~/composables/live-ops/colors';
import CollaboratorCursors from './CollaboratorCursors.vue';
import { useCanvasHoverStore } from '~/stores/canvas-hover-store';
import { useEffectEditorStore } from '~/stores/effect-editor-store';
import { useEffectMembership } from '~/composables/effects/use-effect-membership';
import EffectCanvasOverlay from './canvas-tools/EffectCanvasOverlay.vue';
import SelectionFrameOverlay from './selection-frame/SelectionFrameOverlay.vue';
import { handleCursor, type FrameHandle } from './selection-frame/selection-frame-geometry';
import { overlayCapturesPointer } from './canvas-tools/canvas-gating';
import { overlayClickSelection } from './canvas-tools/fixture-click';
import { resolveCanvasFeatures, selectionGestures, type CanvasFeatures } from './canvas-features';

/**
 * The fixture canvas — in the editor and embedded (dialogs, extension host
 * view `sceneCanvas`). `features` says what it offers (`canvas-features.ts`;
 * default: the full editor); only those tools, handles and side effects
 * exist. With `pickable`, a click on a pickable fixture emits `pick`
 * instead of selecting (e.g. "which fixture is this device?").
 */
interface Props {
  fixtures: Fixture[];
  width?: number;
  height?: number;
  /** What the canvas offers; merged over the full editor set. */
  features?: Partial<CanvasFeatures>;
  /**
   * Fixtures a click picks (emits `pick`); without it nothing is pickable.
   * A click picks, a drag still moves (when `move` is on).
   */
  pickable?: (id: string | number) => boolean;
  /** Fixtures drawn greyed out (e.g. the ones that cannot be picked). */
  dimmed?: (id: string | number) => boolean;
  /** Fixtures that blink white on the canvas, by id (not by DMX address). */
  blinking?: readonly (string | number)[];
  /** Pick mark per fixture: `available` (ring) or `taken` (ring + badge), null = none. */
  marked?: (id: string | number) => 'available' | 'taken' | 'current' | null;
}

interface Emits {
  (e: 'deleteFixture', fixture: Fixture): void;
  (e: 'delete-selected'): void;
  (e: 'group'): void;
  (e: 'ungroup', group: FixtureGroup): void;
  /** A pickable fixture was clicked. */
  (e: 'pick', id: string | number): void;
  /**
   * Right-click on the canvas (not on a kind handle): the nearest fixture
   * under the pointer (null on empty canvas), the normalized position
   * (top view) and the client coordinates for a menu.
   */
  (e: 'canvas-context', target: { id: string | number | null; position: { x: number; y: number }; clientX: number; clientY: number }): void;
}

const props = defineProps<Props>();
const emit = defineEmits<Emits>();
/** The resolved feature set. `renderer` is read once at mount. */
const features = computed(() => resolveCanvasFeatures(props.features));
const renderer = features.value.renderer;

import { WORLD_WIDTH, WORLD_HEIGHT, STAGE_SIZE_METERS } from '~/utils/engine/constants';

// ─── Responsive Sizing ───────────────────────────────────────────────────────
const viewportEl = ref<HTMLElement | null>(null);
import { useEditorViewport } from './composables/use-editor-viewport';

const { editorWidth, editorHeight } = useEditorViewport(
  viewportEl,
  props.width || 800,
  props.height || 600,
  () => {
    if (props.fixtures.length > 0) zoomToFit();
  },
  () => {
    fixtureCanvas.value?.draw();
  }
);

// ─── Composables ─────────────────────────────────────────────────────────────
const { camera, viewportToWorld, worldToViewport, onWheel, centerOn, fitAll } = useCamera();
const history = useHistory();
const engineStore = useEngineStore();
/** Id lookups over `props.fixtures` (the store's fixture index for the live list; scans otherwise). */
const fixtureLookup = createFixtureListLookup(() => props.fixtures, engineStore);

// Effect editor gating (rule 13): in the Motion / Texture tab — and in the
// Steps tab while the Gradient tool is armed — the effect overlay owns the
// pointer: fixtures get no hover, swap handles or selection.
const effectEditor = useEffectEditorStore();
// The tools work in every view face (view per element), so no face gating.
const effectOwnsPointer = computed(() => features.value.effectOverlay && overlayCapturesPointer(effectEditor.state));

/** Fixture under a viewport point (Reassign clicks of the effect overlay). */
function hitTestFixture(vx: number, vy: number): string | null {
  return fixtureCanvas.value?.hitTest(vx, vy) ?? null;
}

/** Member mode of the effect timeline (a motion/texture element is selected). */
const effectMembership = useEffectMembership();

/**
 * Select-tool click on the effect overlay (Motion / Texture tab) that member
 * mode did not take (`memberToggle`): another fixture moves the selection
 * (the panel stays open on it), empty canvas clears it (the panel closes).
 */
function onOverlayFixtureClick(id: string | number | null, additive: boolean) {
  const fixture = id === null ? null : fixtureLookup.byStringId(id) ?? null;
  const next = overlayClickSelection(fixture as unknown as SceneNode | null, selectedIdsModel.value, additive);
  if (next) selectedIdsModel.value = next;
}

// ─── Zoom ─────────────────────────────────────────────────────────────────────
/** Current view face of the canvas (zoom targets are projected onto it). */
const canvasView = useCanvasViewStore();

function zoomTo(node: SceneNode) {
  // Hidden editor (other viewport mode active): centering against a 0×0
  // viewport would throw the camera permanently off-world.
  if (editorWidth.value < 50 || editorHeight.value < 50) return;
  // Center of the fixture origins as drawn in the current view face.
  const members = node instanceof FixtureGroup ? node.getAllFixtures() : [node as Fixture];
  const center = faceCenter(members, canvasView.face, WORLD_WIDTH, WORLD_HEIGHT);
  if (!center) return;
  if (camera.scale < 1.0) camera.scale = 1.0;
  centerOn(center.wx, center.wy, editorWidth.value, editorHeight.value);
}

/** Fits the camera to all heads as projected in the current view face. */
function zoomToFit() {
  if (editorWidth.value < 50 || editorHeight.value < 50) return;
  const points = faceFitPoints(props.fixtures, canvasView.face, WORLD_WIDTH, WORLD_HEIGHT);
  fitAll(points, editorWidth.value, editorHeight.value);
  fixtureCanvas.value?.draw();
}

// One camera per view face: restore on switch, fit on the first visit (the
// editor's camera). An embedded view just fits on a face switch, and once
// its first fixtures exist (e.g. created while it is open).
if (features.value.persistCamera) useFaceCamera(camera, zoomToFit, () => fixtureCanvas.value?.draw());
else {
  watch(() => canvasView.face, zoomToFit);
  watch(() => props.fixtures.length, (n, before) => { if (n > 0 && before === 0) zoomToFit(); });
}

defineExpose({ zoomTo, zoomToFit });

const selectedIdsModel = defineModel<Set<string | number>>('selectedIds', { default: () => new Set() });

const fixtureCanvas = ref<InstanceType<typeof FixtureCanvas> | null>(null);
/** Greyed-out fixtures (`dimmed`); undefined when nothing is dimmed. */
/** Pick marks by fixture id (undefined when nothing is marked). */
const marks = computed(() => {
  const marked = props.marked;
  if (!marked) return undefined;
  const out = new Map<string | number, 'available' | 'taken' | 'current'>();
  for (const f of props.fixtures) {
    const m = marked(f.id);
    if (m) out.set(f.id, m);
  }
  return out;
});
/** Blinking fixtures as a set (undefined when none). */
const highlightIds = computed(() => (props.blinking?.length ? new Set(props.blinking) : undefined));
const mutedIds = computed(() => {
  const dimmed = props.dimmed;
  return dimmed ? new Set(props.fixtures.filter(f => dimmed(f.id)).map(f => f.id)) : undefined;
});

// Assign mode ends by itself when there is no effect to assign to (e.g. the
// last fixture left it, or the focus moved off the layer).
watch(effectMembership.candidate, (c) => {
  if (features.value.effectOverlay && !c && effectEditor.assigning) effectEditor.setAssigning(false);
});

// Assign mode outlines on the canvas (members yellow, selected non-members
// dimmed); re-sent when the canvas (re)mounts.
watch([() => effectMembership.outlines.value, fixtureCanvas], ([outlines, canvas]) => {
  if (features.value.effectOverlay) canvas?.syncEffectFocus(outlines);
}, { immediate: true });

const { selectedIds, editingId, focusedHandle, interaction, alignmentGuides, selectionFrame, onFrameHandleStart, onViewportMouseDown, onMouseMove, onMouseUp, tryDeleteHandleAt, deleteFocusedHandle } =
  useSelection(
    () => props.fixtures,
    () => WORLD_WIDTH,
    () => WORLD_HEIGHT,
    viewportToWorld,
    (before, after) => {
      history.execute(new MoveFixtureCommand(props.fixtures, before, after));
    },
    (before, after) => {
      history.execute(new RotateFixtureCommand(props.fixtures, before, after));
    },
    selectedIdsModel,
    () => fixtureCanvas.value,
    (fixture, before, after, description) => {
      history.execute(new SetFixtureKindConfigCommand(props.fixtures, fixture.id, before, after, description));
    },
    () => camera.scale,
    () => engineStore.sceneNodes,
    () => ({ width: editorWidth.value, height: editorHeight.value }),
    () => selectionGestures(features.value),
  );

// ─── Swap handles (Figma-style: drag a center dot; hovered partner moves aside, ghost shows the landing spot) ───
const { handles: swapHandles, ghosts: swapGhosts, swapDrag, isOverHandle: isOverSwapHandle,
  onMouseDown: onSwapMouseDown, onMouseMove: onSwapMouseMove, onMouseUp: onSwapMouseUp } = useSwapHandles({
  getFixtures: () => props.fixtures,
  selectedIds,
  worldWidth: WORLD_WIDTH,
  worldHeight: WORLD_HEIGHT,
  worldToViewport,
  viewportToWorld,
  getScale: () => camera.scale,
  // Handles, hover zones and ghosts follow the face the canvas shows.
  getFace: () => canvasView.face,
  // Hidden while another interaction owns the pointer.
  isAvailable: () => features.value.swap && interaction.value.type === 'idle' && !effectOwnsPointer.value,
  // Swap drags write positions only: the moved fixtures are synced as a
  // move (no value compare, no full sync over every fixture).
  onLayoutChange: (moved) => {
    engineStore.triggerCanvasSync(moved, true);
    fixtureCanvas.value?.sync(moved);
  },
  onSwap: (before, after) => {
    history.execute(new MoveFixtureCommand(props.fixtures, before, after));
    const ids = new Set(after.map(s => s.id));
    const moved = props.fixtures.filter(f => ids.has(f.id));
    engineStore.triggerCanvasSync(moved, true);
    fixtureCanvas.value?.sync(moved);
  },
});

// ─── Sidebar drag & drop: group fixtures are drop zones, the target group is outlined ───
const { highlights: dropHighlights, onDragOver: onSceneDragOver, onDragLeave: onSceneDragLeave, onDrop: onSceneDrop } =
  useCanvasSceneDrop({
    getFixtures: () => props.fixtures,
    hitTest: hitTestFixture,
    rect,
    worldToViewport,
    getScale: () => camera.scale,
    worldWidth: WORLD_WIDTH,
    worldHeight: WORLD_HEIGHT,
    // Drop outlines sit where the current face draws each fixture.
    getFace: () => canvasView.face,
  });

/** Neutral, low-key handle color — must not compete with the fixture glows. */
const SWAP_HANDLE_COLOR = '#9ca3af';
/** Outline color of the swap ghosts (where each fixture would land). */
const SWAP_GHOST_COLOR = 'rgba(255, 255, 255, 0.75)';

// ─── Alignment-guide overlay (Figma-style smart guides) ──────────────────────
const GUIDE_COLOR = '#c2578f';
/** How far a guide line extends past the outermost matched center, in CSS px. */
const GUIDE_EXTEND_PX = 8;
const WORLD_PX_PER_METER = WORLD_WIDTH / STAGE_SIZE_METERS;

const guideOverlay = computed(() => {
  const res = alignmentGuides.value;
  if (!res) return null;

  const lines: Array<{ x1: number; y1: number; x2: number; y2: number; dashed: boolean }> = [];
  const marks: Array<{ x: number; y: number }> = [];
  for (const g of res.guides) {
    // draggedPoint (not draggedCenter): for an edge match the line runs along
    // the group's outermost row, which the dragged center doesn't lie on.
    const pts = [...g.matchedCenters, g.draggedPoint];
    // A dot over every involved fixture (group members individually), not just
    // the aggregate center — so a group's alignment reads as "all these dots
    // line up on one axis" while the guide line runs through its center.
    for (const p of g.marks) {
      const v = worldToViewport(p[0]!, p[1]!);
      marks.push({ x: v.x, y: v.y });
    }
    if (g.axis === 0) {
      const ys = pts.map(p => p[1]!);
      const a = worldToViewport(g.value, Math.min(...ys));
      const b = worldToViewport(g.value, Math.max(...ys));
      lines.push({ x1: a.x, y1: a.y - GUIDE_EXTEND_PX, x2: b.x, y2: b.y + GUIDE_EXTEND_PX, dashed: g.dashed });
    } else {
      const xs = pts.map(p => p[0]!);
      const a = worldToViewport(Math.min(...xs), g.value);
      const b = worldToViewport(Math.max(...xs), g.value);
      lines.push({ x1: a.x - GUIDE_EXTEND_PX, y1: a.y, x2: b.x + GUIDE_EXTEND_PX, y2: b.y, dashed: g.dashed });
    }
  }

  const gaps: Array<{ x1: number; y1: number; x2: number; y2: number; lx: number; ly: number; label: string }> = [];
  for (const gap of res.spacing) {
    const label = `${(gap.distance / WORLD_PX_PER_METER).toFixed(2)} m`;
    const a = worldToViewport(gap.from[0]!, gap.from[1]!);
    const b = worldToViewport(gap.to[0]!, gap.to[1]!);
    gaps.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, lx: (a.x + b.x) / 2, ly: (a.y + b.y) / 2, label });
  }

  return { lines, marks, gaps };
});

// Viewport-space endpoints of the shift line-select tool, for the SVG overlay.
const lineOverlay = computed(() => {
  if (interaction.value.type !== 'line') return null;
  const a = worldToViewport(interaction.value.start.x, interaction.value.start.y);
  const b = worldToViewport(interaction.value.end.x, interaction.value.end.y);
  return { x1: a.x, y1: a.y, x2: b.x, y2: b.y };
});

const effectEngine = inject<EffectEngine>('effectEngine');
const liveBus = useLiveBusStore();
const { remoteSelections, remoteCameras, followedSessionId } = storeToRefs(liveBus);

// Follow mode: mirror the remote user's full camera state (position + zoom)
// — but only when they're in the editor (their camera has context='editor').
watchEffect(() => {
  if (!features.value.collaboration) return;
  const sid = followedSessionId.value;
  if (!sid) return;
  const remote = remoteCameras.value.get(sid);
  if (!remote) return;
  if (remote.context && remote.context !== 'editor') return;
  camera.x = remote.x;
  camera.y = remote.y;
  camera.scale = remote.scale;
});

// Broadcast camera state so followers can mirror our viewport
watch(camera, (c) => {
  if (features.value.collaboration && !followedSessionId.value) {
    liveBus.dispatch('camera.sync', { x: c.x, y: c.y, scale: c.scale, context: 'editor' });
  }
}, { deep: true });

watch(selectedIdsModel, (newVal) => {
  if (features.value.effectOverlay && effectEngine && newVal.size === 0) {
    effectEngine.activeModifier.value = null;
  }
  if (features.value.collaboration) liveBus.dispatch('selection.set', { ids: Array.from(newVal) });
});

watch([() => engineStore.channelsRevision, () => history.version.value], () => {
  fixtureCanvas.value?.sync();
});

watch(remoteSelections, (sel) => {
  if (!features.value.collaboration) return;
  const entries: Array<{ id: string; r: number; g: number; b: number }> = [];
  for (const [userId, ids] of sel.entries()) {
    const hex = userColor(userId).replace('#', '');
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    for (const id of ids) {
      entries.push({ id: String(id), r, g, b });
    }
  }
  fixtureCanvas.value?.syncRemoteSelections(entries);
});

function rect(): DOMRect {
  return viewportEl.value!.getBoundingClientRect();
}

// ─── Selection frame (Figma-style box with handles; a handle drag spreads / squeezes positions) ───
/** Handles are offered when the canvas may move fixtures and nothing else owns the pointer. */
const frameInteractive = computed(() =>
  features.value.move && features.value.selection === 'multi' && !effectOwnsPointer.value && !swapDrag.value);

/** A frame handle was pressed: the selection composable runs the drag from here. */
function onFrameHandleDown(handle: FrameHandle) {
  onFrameHandleStart(handle);
  cursor.value = handleCursor(handle);
}

// ─── Cursor ───────────────────────────────────────────────────────────────────
const cursor = ref('default');

/** Nearest pickable fixture under the pointer (pick mode), else null. */
function pickableAt(e: MouseEvent): string | number | null {
  if (!props.pickable) return null;
  const r = rect();
  const ids = fixtureCanvas.value?.hitTestStack(e.clientX - r.left, e.clientY - r.top) ?? [];
  for (const hit of ids) {
    const f = fixtureLookup.byStringId(hit);
    if (f && props.pickable(f.id)) return f.id;
  }
  return null;
}

function updateCursor(e: MouseEvent) {
  // No selection tools: only "pickable here" matters.
  if (features.value.selection === 'none') {
    cursor.value = pickableAt(e) !== null ? 'pointer' : 'default';
    return;
  }
  const t = interaction.value.type;
  if (swapDrag.value) { cursor.value = 'grabbing'; return; }
  if (t === 'drag') { cursor.value = 'grabbing'; return; }
  if (t === 'scale') { const iv = interaction.value; if (iv.type === 'scale') cursor.value = handleCursor(iv.handle); return; }
  if (t === 'kind-handle') { cursor.value = 'grabbing'; return; }
  if (t === 'line') { cursor.value = 'crosshair'; return; }
  // Shift held (before/without a drag) previews the line-select tool.
  if (e.shiftKey && features.value.selection === 'multi') { cursor.value = 'crosshair'; return; }
  if (t === 'rotate') { cursor.value = 'url("data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\' width=\'20\' height=\'20\' viewBox=\'0 0 20 20\'%3E%3Cpath d=\'M10 2 A8 8 0 1 1 2 10\' fill=\'none\' stroke=\'white\' stroke-width=\'2\' stroke-linecap=\'round\'/%3E%3Cpolygon points=\'10,0 7,4 13,4\' fill=\'white\'/%3E%3C/svg%3E") 10 10, alias'; return; }
  const r = rect();
  const vx = e.clientX - r.left;
  const vy = e.clientY - r.top;
  if (t === 'idle' && isOverSwapHandle(vx, vy)) { cursor.value = 'grab'; return; }
  const handleHit = features.value.kindHandles ? fixtureCanvas.value?.hitTestHandle?.(vx, vy) : undefined;
  if (handleHit) {
    const role = fixtureLookup.byStringId(handleHit.fixtureId)?.kind?.compiled?.handles.find(h => h.id === handleHit.handleId)?.role;
    cursor.value = role === 'midpoint' ? 'copy' : 'grab';
  } else if (features.value.rotate && fixtureCanvas.value?.hitTestRotationZone(vx, vy)) {
    cursor.value = 'url("data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\' width=\'20\' height=\'20\' viewBox=\'0 0 20 20\'%3E%3Cpath d=\'M10 2 A8 8 0 1 1 2 10\' fill=\'none\' stroke=\'white\' stroke-width=\'2\' stroke-linecap=\'round\'/%3E%3Cpolygon points=\'10,0 7,4 13,4\' fill=\'white\'/%3E%3C/svg%3E") 10 10, alias';
  } else if (pickableAt(e) !== null) {
    // Pick mode: a click picks (a drag still moves).
    cursor.value = 'pointer';
  } else if (fixtureCanvas.value?.hitTest(vx, vy)) {
    cursor.value = features.value.move ? 'grab' : 'pointer';
  } else {
    cursor.value = 'default';
  }
}

// ─── Viewport event delegation ─────────────────────────────────────────────────
function handleWheel(e: WheelEvent) {
  if (features.value.collaboration) liveBus.followedSessionId = null; // user navigated → stop following
  onWheel(e, rect());
}
/** Pick mode: the pickable fixture pressed on and where (a click without movement picks it on release). */
let pickPress: { id: string | number; x: number; y: number } | null = null;
/** Movement (px) up to which a press counts as a click. */
const PICK_CLICK_PX = 4;

function handleMouseDown(e: MouseEvent) {
  pickPress = null;
  // Middle-mouse or space-drag pans the viewport — stop following
  if (e.button === 1 && features.value.collaboration) liveBus.followedSessionId = null;
  // Swap handles sit on top of the fixture bodies, so they win over pick/select/drag.
  if (onSwapMouseDown(e, rect())) { updateHoveredFixture(e); updateCursor(e); return; }
  // Pick mode: remember the press; selection and drag (if offered) still run.
  if (props.pickable && e.button === 0) {
    const id = pickableAt(e);
    if (id !== null) pickPress = { id, x: e.clientX, y: e.clientY };
  }
  onViewportMouseDown(e, rect());
}

/** Emits `pick` when the press on a pickable fixture ended without moving. */
function finishPick(e?: MouseEvent) {
  const press = pickPress;
  pickPress = null;
  if (!press || !e || e.type === 'mouseleave') return;
  if (Math.hypot(e.clientX - press.x, e.clientY - press.y) <= PICK_CLICK_PX) emit('pick', press.id);
}

/**
 * Right-click / ctrl-click on a kind handle deletes it (when the kind's
 * `onHandleDelete` allows it). Using the `contextmenu` event rather than `mousedown` button=2
 * keeps this working on macOS where ctrl-click fires contextmenu without a
 * matching button=2 mousedown.
 */
function handleContextMenu(e: MouseEvent) {
  e.preventDefault();
  const r = rect();
  const vx = e.clientX - r.left;
  const vy = e.clientY - r.top;
  if (features.value.kindHandles && tryDeleteHandleAt(vx, vy)) {
    fixtureCanvas.value?.sync();
    return;
  }
  // Report the target (embedded views build their own menu from it).
  const hit = fixtureCanvas.value?.hitTestStack(vx, vy)[0];
  const fixture = hit ? fixtureLookup.byStringId(hit) : undefined;
  const world = viewportToWorld(vx, vy);
  emit('canvas-context', {
    id: fixture?.id ?? null,
    position: { x: world.x / WORLD_WIDTH, y: world.y / WORLD_HEIGHT },
    clientX: e.clientX,
    clientY: e.clientY,
  });
}

/**
 * Keyboard delete for the focused kind handle.
 *
 * Registered in the CAPTURE phase so it fires before the page-level
 * `useShortcuts` Delete-handler (which would otherwise delete the whole
 * fixture). If a vertex is actually focused and removable we consume the
 * event with `stopImmediatePropagation` so no other handler runs. When no
 * vertex is focused we leave the event alone and the normal "delete fixture"
 * behaviour kicks in.
 */
function handleKeyDown(e: KeyboardEvent) {
  if (!features.value.kindHandles) return;
  if (e.key !== 'Backspace' && e.key !== 'Delete') return;
  const target = e.target as HTMLElement | null;
  if (target && (
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.isContentEditable
  )) return;
  if (!focusedHandle.value) return;
  if (deleteFocusedHandle()) {
    e.preventDefault();
    e.stopImmediatePropagation();
    fixtureCanvas.value?.sync();
  }
}

onMounted(() => {
  window.addEventListener('keydown', handleKeyDown, { capture: true });
});
onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleKeyDown, { capture: true });
});
// ─── Hover (mirrored as a row highlight in the scene sidebar) ────────────────
const canvasHoverStore = useCanvasHoverStore();
/** The sidebar hover, only when this canvas publishes it (`hoverSync`). */
const canvasHover = {
  setHovered: (id: string | null, swap?: boolean) => { if (features.value.hoverSync) canvasHoverStore.setHovered(id, swap); },
};

/**
 * Publishes the fixture under the pointer so the sidebar can highlight its row.
 * During a swap drag the grabbed fixture is always under the pointer, so the
 * swap partner (or nothing) is published instead.
 */
function updateHoveredFixture(e: MouseEvent) {
  const drag = swapDrag.value;
  if (drag) {
    canvasHover.setHovered(drag.targetId !== null ? String(drag.targetId) : null, true);
    return;
  }
  const r = rect();
  canvasHover.setHovered(fixtureCanvas.value?.hitTest(e.clientX - r.left, e.clientY - r.top) ?? null);
}

onBeforeUnmount(() => canvasHover.setHovered(null));

function handleMouseMove(e: MouseEvent) {
  /** Fixtures a drag move changed (list order), for the collaboration broadcast. */
  let dragged: readonly Fixture[] | undefined;
  // Swap state first, so the hover reflects this move's partner.
  if (onSwapMouseMove(e, rect())) { updateHoveredFixture(e); updateCursor(e); return; }
  if (effectOwnsPointer.value) {
    // Rule 13: no fixture hover while the effect overlay owns the pointer.
    canvasHover.setHovered(null);
    cursor.value = 'default';
  } else {
    updateHoveredFixture(e);
    const changed = onMouseMove(e, rect());
    const t = interaction.value.type;
    if (t === 'drag' || t === 'scale') dragged = changed;
    // Only the fixtures this move changed are re-encoded.
    if (t === 'drag' || t === 'scale' || t === 'rotate' || t === 'kind-handle') fixtureCanvas.value?.sync(changed);
    updateCursor(e);
  }

  if (!features.value.collaboration) return;
  // Broadcast cursor position (bus throttles via rAF internally)
  const r = rect();
  const world = viewportToWorld(e.clientX - r.left, e.clientY - r.top);
  liveBus.dispatch('cursor.move', { wx: world.x, wy: world.y, context: 'editor' });

  // Broadcast live drag positions if dragging: the fixtures this move
  // changed are the dragged ones in list order (a scan of every fixture found the same).
  if ((interaction.value.type === 'drag' || interaction.value.type === 'scale') && dragged) {
    const fixtures: Array<{ id: string | number; x: number; y: number }> = [];
    for (const f of dragged) fixtures.push({ id: f.id, x: f.fixturePosition.x, y: f.fixturePosition.y });
    if (fixtures.length > 0) liveBus.dispatch('fixture.drag', { fixtures });
  }
}
function handleMouseUp(e?: MouseEvent) {
  finishPick(e);
  if (e?.type === 'mouseleave') canvasHover.setHovered(null);
  // Leaving the viewport cancels a swap preview instead of committing it.
  if (onSwapMouseUp(e?.type === 'mouseleave')) {
    // Drag ended: back to plain hover of whatever is under the pointer.
    if (e && e.type !== 'mouseleave') updateHoveredFixture(e); else canvasHover.setHovered(null);
    if (e) updateCursor(e); else cursor.value = 'default';
    return;
  }
  const t = interaction.value.type;
  const wasInteracting = t === 'drag' || t === 'scale' || t === 'rotate';
  onMouseUp();
  if (wasInteracting) fixtureCanvas.value?.sync();
  if (e) updateCursor(e); else cursor.value = 'default';
}
</script>

<template>
  <div
    ref="viewportEl"
    v-bind="$attrs"
    class="viewport"
    :style="{ cursor }"
    @wheel.prevent="handleWheel"
    @mousedown="handleMouseDown"
    @mousemove="handleMouseMove"
    @mouseup="handleMouseUp"
    @mouseleave="handleMouseUp"
    @contextmenu="handleContextMenu"
    @dragover="features.sceneDrop && onSceneDragOver($event)"
    @dragleave="features.sceneDrop && onSceneDragLeave($event)"
    @drop="features.sceneDrop && onSceneDrop($event)"
  >
    <!-- WASM Canvas: grid, fixture glows, borders, marquee -->
    <FixtureCanvas
      ref="fixtureCanvas"
      :fixtures="fixtures"
      :selected-ids="selectedIds"
      :editing-id="editingId"
      :focused-handle="focusedHandle"
      :interaction="interaction"
      :camera="camera"
      :world-width="WORLD_WIDTH"
      :world-height="WORLD_HEIGHT"
      :viewport-width="editorWidth"
      :viewport-height="editorHeight"
      :renderer="renderer"
      :muted-ids="mutedIds"
      :highlight-ids="highlightIds"
      :marks="marks"
      :always-labels="features.labels === 'always'"
    />

    <!-- Shift line-select tool: the virtual line drawn across fixtures -->
    <svg
      v-if="lineOverlay"
      class="absolute inset-0 w-full h-full pointer-events-none"
    >
      <line
        :x1="lineOverlay.x1"
        :y1="lineOverlay.y1"
        :x2="lineOverlay.x2"
        :y2="lineOverlay.y2"
        stroke="var(--primary, #3b82f6)"
        stroke-width="1.5"
        stroke-dasharray="4 4"
      />
      <circle :cx="lineOverlay.x1" :cy="lineOverlay.y1" r="3" fill="var(--primary, #3b82f6)" />
      <circle :cx="lineOverlay.x2" :cy="lineOverlay.y2" r="3" fill="var(--primary, #3b82f6)" />
    </svg>

    <!-- Alignment guides: center-align lines + equal-spacing labels while dragging -->
    <svg
      v-if="guideOverlay"
      class="absolute inset-0 w-full h-full pointer-events-none"
    >
      <line
        v-for="(l, i) in guideOverlay.lines"
        :key="`gl-${i}`"
        :x1="l.x1" :y1="l.y1" :x2="l.x2" :y2="l.y2"
        :stroke="GUIDE_COLOR"
        stroke-width="1"
        :stroke-dasharray="l.dashed ? '4 4' : undefined"
      />
      <circle
        v-for="(m, i) in guideOverlay.marks"
        :key="`gm-${i}`"
        :cx="m.x" :cy="m.y" r="2.5"
        fill="none"
        :stroke="GUIDE_COLOR"
        stroke-width="1"
      />
      <g v-for="(gap, i) in guideOverlay.gaps" :key="`gs-${i}`">
        <line
          :x1="gap.x1" :y1="gap.y1" :x2="gap.x2" :y2="gap.y2"
          :stroke="GUIDE_COLOR"
          stroke-width="1"
          stroke-dasharray="2 3"
        />
        <rect
          :x="gap.lx - (gap.label.length * 3.4 + 6)"
          :y="gap.ly - 9"
          :width="gap.label.length * 6.8 + 12"
          height="18"
          rx="4"
          :fill="GUIDE_COLOR"
        />
        <text
          :x="gap.lx" :y="gap.ly"
          fill="white"
          font-size="11"
          font-family="ui-monospace, monospace"
          text-anchor="middle"
          dominant-baseline="central"
        >{{ gap.label }}</text>
      </g>
    </svg>

    <!-- Selection frame: box around the selected fixtures; its handles spread / squeeze their positions -->
    <SelectionFrameOverlay
      v-if="features.selection === 'multi'"
      :frame="effectOwnsPointer ? null : selectionFrame"
      :world-to-viewport="worldToViewport"
      :interactive="frameInteractive"
      @handle-down="onFrameHandleDown"
    />

    <!-- Swap handles: a center dot per selected fixture (multi-selection only).
         While dragging one over a partner, ghost outlines show where both would land. -->
    <svg
      v-if="swapHandles.length > 0 || swapGhosts.length > 0"
      class="absolute inset-0 w-full h-full pointer-events-none"
    >
      <rect
        v-for="g in swapGhosts"
        :key="`sg-${g.id}`"
        :x="-g.halfW" :y="-g.halfH"
        :width="g.halfW * 2" :height="g.halfH * 2"
        rx="4"
        :transform="`translate(${g.x} ${g.y}) rotate(${g.rotation})`"
        fill="rgba(255, 255, 255, 0.06)"
        :stroke="SWAP_GHOST_COLOR"
        stroke-width="1.5"
      />
      <circle
        v-for="h in swapHandles"
        :key="`sw-${h.id}`"
        :cx="h.x" :cy="h.y" r="3.5"
        :fill="SWAP_HANDLE_COLOR"
        stroke="rgba(0, 0, 0, 0.5)"
        stroke-width="1"
        opacity="0.7"
      />
    </svg>

    <!-- Sidebar drag: outline of every fixture in the group the drop would land in -->
    <svg
      v-if="dropHighlights.length > 0"
      class="absolute inset-0 w-full h-full pointer-events-none"
    >
      <rect
        v-for="h in dropHighlights"
        :key="`dh-${h.id}`"
        :x="-h.halfW" :y="-h.halfH"
        :width="h.halfW * 2" :height="h.halfH * 2"
        rx="4"
        :transform="`translate(${h.x} ${h.y}) rotate(${h.rotation})`"
        fill="color-mix(in oklab, var(--primary) 15%, transparent)"
        stroke="var(--primary, #3b82f6)"
        stroke-width="1.5"
      />
    </svg>

    <!-- Effect editor (plan §4.3): motion glyphs, handles, tool gestures; owns the pointer in Motion/Texture -->
    <EffectCanvasOverlay
      v-if="features.effectOverlay"
      :editor-width="editorWidth"
      :editor-height="editorHeight"
      :camera="camera"
      :world-width="WORLD_WIDTH"
      :world-height="WORLD_HEIGHT"
      :world-to-viewport="worldToViewport"
      :hit-test-fixture="hitTestFixture"
      :member-toggle="effectMembership.toggle"
      :member-hint="effectMembership.hint"
      @fixture-click="onOverlayFixtureClick"
    />

    <!-- Collaborator cursors + remote selections -->
    <CollaboratorCursors v-if="features.collaboration" :camera="camera" />

  </div>
</template>

<style scoped>
.viewport {
  position: relative;
  background: #101010;
  border: 1px solid rgba(255, 255, 255, 0.06);
  border-radius: 12px;
  overflow: hidden;
  user-select: none;
  outline: none;
}
</style>

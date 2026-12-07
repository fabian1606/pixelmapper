<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount, watch, inject, nextTick, toRaw } from 'vue';
import type { Fixture } from '~/utils/engine/core/fixture';
import { isCoveredBySelection } from '~/utils/engine/scene-tree';
import type { Interaction } from './composables/use-selection';
import type { Camera } from './composables/use-camera';
import type { EffectEngine } from '~/utils/engine/engine';
import { storeToRefs } from 'pinia';
import { useEngineStore } from '~/stores/engine-store';
import { useCanvasViewStore } from '~/stores/canvas-view-store';
import { VIEW_FACE_ID } from '~/utils/views/view-faces';
import { drawCanvasFrame } from '~/utils/engine/canvas-frame';
import { CanvasSceneEncoder } from './canvas-scene-encoder';
import { registerEditorCanvas } from '~/utils/agents/screenshot/editor-canvas';

import initWasm, { WasmCanvas } from 'rs-engine-canvas';
import wasmUrl from 'rs-engine-canvas/rs_engine_canvas_bg.wasm?url';

interface Props {
  fixtures: Fixture[];
  selectedIds: Set<string | number>;
  /** Id of the kind fixture currently in edit mode (all handles active). */
  editingId: string | number | null;
  /** Focused handle (highlight ring; Delete target). */
  focusedHandle: { fixtureId: string | number; handleId: string } | null;
  interaction: Interaction;
  camera: Camera;

  worldWidth: number;
  worldHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  /**
   * Who draws: `worker` (default) — the editor canvas, transferred to the
   * engine worker (one per app). `local` — a second view of the same scene
   * (e.g. the RDM setup dialog): the main-thread `WasmCanvas` gets its own
   * WebGL context and draws every frame with the engine's output buffer.
   */
  renderer?: 'worker' | 'local';
  /** Fixtures drawn greyed out (light, body and label faint). */
  mutedIds?: ReadonlySet<string | number>;
  /**
   * Fixtures that blink white (2 Hz like the Highlight), drawn per fixture
   * by the canvas — not through DMX, so fixtures sharing addresses stay put.
   */
  highlightIds?: ReadonlySet<string | number>;
  /** Pick marks (same ring, colour per state): `current` yellow, `available` white, `taken` white + check badge. */
  marks?: ReadonlyMap<string | number, 'available' | 'taken' | 'current'>;
  /** Fixture names at every zoom level (local renderer only; the worker canvas keeps zoom-dependent names). */
  alwaysLabels?: boolean;
}

const props = withDefaults(defineProps<Props>(), { renderer: 'worker' });
/** Local mode: no worker, the main-thread canvas draws itself. Fixed per instance. */
const local = props.renderer === 'local';
/** Zero DMX buffer while the engine has produced no output yet (local mode). */
const EMPTY_DMX = new Uint8Array(512 * 64);

// Engine holds the worker that owns the OffscreenCanvas (drawing happens there).
const effectEngine = inject<EffectEngine | undefined>('effectEngine');
const engineStore = useEngineStore();
// View face the canvas projects onto (view faces plan, Phase 3).
const { face } = storeToRefs(useCanvasViewStore());

// Local WasmCanvas — NO init_gl. Used only for hit-test / marquee-select on
// the main thread so input handlers stay synchronous. State (camera, viewport,
// world, fixtures, marquee, selected) is mirrored from the worker side.
let localCanvas: WasmCanvas | null = null;
const canvasEl = ref<HTMLCanvasElement | null>(null);
let rafId: number | null = null;
let canvasTransferred = false;

// ─── Sync: Camera / Viewport / Marquee (every RAF — cheap postMessages + local mirror) ──────
function syncState() {
  if (effectEngine && !local) {
    effectEngine.setCanvasCamera(props.camera.x, props.camera.y, props.camera.scale);
    effectEngine.setCanvasViewport(props.viewportWidth, props.viewportHeight);
    effectEngine.setCanvasWorld(props.worldWidth, props.worldHeight);

    if (props.interaction.type === 'marquee') {
      const { start, end } = props.interaction;
      effectEngine.setCanvasMarquee(true, start.x, start.y, end.x, end.y);
    } else {
      effectEngine.setCanvasMarquee(false, 0, 0, 0, 0);
    }
  }

  // Mirror to local canvas for hit-testing
  if (localCanvas) {
    localCanvas.set_camera(props.camera.x, props.camera.y, props.camera.scale);
    localCanvas.set_viewport(props.viewportWidth, props.viewportHeight);
    localCanvas.set_world(props.worldWidth, props.worldHeight);
    if (props.interaction.type === 'marquee') {
      const { start, end } = props.interaction;
      localCanvas.set_marquee(true, start.x, start.y, end.x, end.y);
    } else {
      localCanvas.set_marquee(false, 0, 0, 0, 0);
    }
  }
}

// ─── Sync: Fixture geometry + DMX channel indices (compact payload, changed fixtures re-encoded) ──
/** Per-fixture records survive between syncs: a drag re-encodes only what moved. */
const sceneEncoder = new CanvasSceneEncoder();

function syncFixtures() {
  syncScene(undefined);
}

/** Model changes since the last scene sync (store change feed). */
const modelCursor = engineStore.subscribeModelChanges();

/** View state of the last complete or incremental scene sync (copies of the id sets). */
interface SyncedView {
  list: readonly Fixture[];
  muted: Set<string | number>;
  highlight: Set<string | number>;
  marks: Map<string | number, string>;
  editingId: string | number | null;
  focusedId: string | number | null;
}
let syncedView: SyncedView | null = null;

/** True when `fixtures` is the store's flat list (the change feed covers it). */
function isStoreList(fixtures: readonly Fixture[]): boolean {
  return toRaw(fixtures) === toRaw(engineStore.flatFixtures);
}

/** The view state to remember after a sync. */
function viewOf(list: readonly Fixture[]): SyncedView {
  return {
    list,
    muted: new Set(props.mutedIds ?? []),
    highlight: new Set(props.highlightIds ?? []),
    marks: new Map(props.marks ?? []),
    editingId: props.editingId,
    focusedId: props.focusedHandle?.fixtureId ?? null,
  };
}

/** Ids in exactly one of `a`, `b`. */
function idDiff(a: ReadonlySet<string | number>, b: ReadonlySet<string | number>): (string | number)[] {
  const out: (string | number)[] = [];
  for (const id of a) if (!b.has(id)) out.push(id);
  for (const id of b) if (!a.has(id)) out.push(id);
  return out;
}

/**
 * Fixtures whose record may differ from the last sync: model changes of
 * the change feed plus fixtures whose view state (muted, highlighted,
 * mark, edit mode, focused handle) changed. Null when unknown
 * (first sync, unknown model change, another fixture list): compare all.
 */
function changedSinceSync(changes: Set<Fixture> | null): Set<Fixture> | null {
  const last = syncedView;
  if (!changes || !last || !isStoreList(props.fixtures)) return null;
  const out = changes;
  const addIds = (ids: Iterable<string | number>) => { for (const f of engineStore.fixturesWithIds(ids)) out.add(f); };
  // (The selection is not part of the records: `syncSelected`.)
  addIds(idDiff(last.muted, new Set(props.mutedIds ?? [])));
  addIds(idDiff(last.highlight, new Set(props.highlightIds ?? [])));
  const marks = props.marks ?? new Map();
  for (const [id, mark] of marks) if (last.marks.get(id) !== mark) addIds([id]);
  for (const id of last.marks.keys()) if (!marks.has(id)) addIds([id]);
  const focusedId = props.focusedHandle?.fixtureId ?? null;
  // Edit mode / handle focus: the old and new fixture (handle ids may change on one fixture).
  addIds([last.editingId, props.editingId, last.focusedId, focusedId].filter((id): id is string | number => id !== null));
  return out;
}

/**
 * Syncs the scene. `hint`: the only fixtures changed since the last sync
 * (drag frames), so the encoder compares just those. Without a hint the
 * store's change feed and the view state changes name what to compare.
 */
function syncScene(hint: Iterable<Fixture> | undefined) {
  if (!effectEngine && !local) return;
  // Only the changed records while the record layout stays (drag, selection);
  // the complete payload when it changed or a canvas is new (`invalidate`).
  const state = {
    editingId: props.editingId,
    focusedHandle: props.focusedHandle,
    mutedIds: props.mutedIds,
    highlightIds: props.highlightIds,
    marks: props.marks,
    face: face.value,
  };
  let patch: Uint8Array | null;
  if (hint) patch = sceneEncoder.update(props.fixtures, state, hint);
  else {
    // Drag frames leave their changes in the feed: the next full sync re-checks them.
    const changed = changedSinceSync(modelCursor.take());
    patch = changed ? sceneEncoder.updateChanged(props.fixtures, state, changed) : sceneEncoder.update(props.fixtures, state);
    syncedView = isStoreList(props.fixtures) ? viewOf(props.fixtures) : null;
  }
  if (patch) {
    // An empty patch: nothing but (maybe) moves changed.
    if (patch.length > 8) {
      if (localCanvas) {
        try { localCanvas.patch_scene(patch); } catch (err) {
          console.error('rs-engine-canvas (local) patch_scene failed:', err);
        }
      }
      if (!local) effectEngine?.patchCanvasScene(patch);
    }
    sendMoves();
  } else {
    const references = sceneEncoder.referencing;
    const payload = sceneEncoder.payload();
    // The local mirror first: the worker message copies the payload anyway.
    if (localCanvas) {
      try { localCanvas.sync_scene(payload); } catch (err) {
        console.error('rs-engine-canvas (local) sync_scene failed:', err);
      }
    }
    if (!local) effectEngine?.syncCanvasScene(payload, references);
  }
  // The tree (groups, links) or a new canvas may change what the selection covers.
  if (!hint || !patch) syncSelected();
}

/** Sends the position-only record changes of the last encoder update (drag frames). */
function sendMoves() {
  const moves = sceneEncoder.takeMoves();
  if (!moves) return;
  if (localCanvas) {
    try { localCanvas.move_scene(moves); } catch (err) {
      console.error('rs-engine-canvas (local) move_scene failed:', err);
    }
  }
  if (!local) effectEngine?.moveCanvasScene(moves);
}

// ─── Sync: Selection by record key (the change only — no records, no R-Tree rebuild) ──────────
function syncSelected() {
  if (!effectEngine && !local) return;
  // The store's list: covered fixtures from the selected nodes (same list, same order).
  const covered = isStoreList(props.fixtures)
    ? engineStore.coveredBy(props.selectedIds)
    : props.fixtures.filter(f => isCoveredBySelection(f, props.selectedIds));
  const delta = sceneEncoder.selectionDelta(covered);
  if (!delta) return;
  if (!local) effectEngine?.setCanvasSelectedKeys(delta.added, delta.removed, delta.reset);
  if (localCanvas) localCanvas.set_selected_keys(delta.added, delta.removed, delta.reset);
}

// ─── Sync: View face (ground line in side faces; replayed by the engine on respawn) ──────────
/** Local mode: names at every zoom level or only when zoomed in. */
function syncLabels() {
  if (local) localCanvas?.set_always_labels(!!props.alwaysLabels);
}

function syncFace() {
  const id = VIEW_FACE_ID[face.value];
  if (!local) effectEngine?.setCanvasFace(id);
  localCanvas?.set_face(id);
}

// ─── RAF loop: state sync (worker mode: drawing happens in the worker; local mode: draw here) ─
function startRafLoop() {
  const t0 = performance.now();
  const loop = () => {
    syncState();
    if (local && localCanvas) {
      const buf = engineStore.getOutputBuffer();
      try { drawCanvasFrame(localCanvas, buf.length ? buf : EMPTY_DMX, performance.now() - t0); } catch (err) {
        console.error('rs-engine-canvas (local) draw failed:', err);
        return; // stop drawing; the next mount starts again
      }
    }
    rafId = requestAnimationFrame(loop);
  };
  rafId = requestAnimationFrame(loop);
}

/** Local mode: own WebGL context on the canvas element (no transfer). False when unavailable. */
function initLocalGl(): boolean {
  if (!canvasEl.value || !localCanvas) return false;
  try {
    canvasEl.value.width = props.viewportWidth;
    canvasEl.value.height = props.viewportHeight;
    localCanvas.init_gl(canvasEl.value);
    return true;
  } catch (err) {
    console.warn('[FixtureCanvas] local WebGL renderer unavailable:', err);
    return false;
  }
}

// ─── Init ─────────────────────────────────────────────────────────────────────────────────────
async function initAndDraw() {
  // Local WasmCanvas: hit-tests (both modes) and drawing (local mode).
  try {
    await initWasm({ module_or_path: wasmUrl });
  } catch (err) {
    console.warn('[FixtureCanvas] rs-engine-canvas unavailable:', err);
    return;
  }
  if (!canvasEl.value || (!effectEngine && !local)) return;

  localCanvas = new WasmCanvas();
  // Worker mode: the main-thread canvas only answers hit tests (no
  // occlusion, spatial updates deferred to the next query).
  if (!local) localCanvas.set_hit_test_only(true);
  // A fresh canvas needs the complete scene.
  sceneEncoder.invalidate();

  if (local) {
    if (!initLocalGl()) return;
    syncState();
    syncFace();
    syncLabels();
    syncFixtures();
    startRafLoop();
    return;
  }

  // Hand the canvas drawing surface to the worker so rendering runs off-main.
  // After transfer the HTMLCanvas's width/height attributes become read-only,
  // so set them once here (initial size) and route subsequent resizes through
  // a worker message that mutates OffscreenCanvas.width/height directly.
  if (!effectEngine) return;
  if (!canvasTransferred && 'transferControlToOffscreen' in canvasEl.value) {
    try {
      await effectEngine.ready;
      canvasEl.value.width = props.viewportWidth;
      canvasEl.value.height = props.viewportHeight;
      const offscreen = canvasEl.value.transferControlToOffscreen();
      effectEngine.initCanvas(offscreen);
      canvasTransferred = true;
    } catch (e) {
      console.error('[FixtureCanvas] transferControlToOffscreen failed:', e);
    }
  }

  syncState();    // initial dimensions before R-Tree builds
  syncFace();     // current view face (ground line)
  // The transferred canvas got the replayed (possibly older) complete
  // payload: send the current one.
  sceneEncoder.invalidate();
  syncFixtures(); // initial fixture geometry + selection sync
  startRafLoop();
}

// Agent `screenshot` view "canvas": capture frames from the worker while mounted.
let unregisterCapture: (() => void) | null = null;

onMounted(() => {
  void initAndDraw();
  if (effectEngine && !local) unregisterCapture = registerEditorCanvas(() => effectEngine.captureCanvas());
});

onBeforeUnmount(() => {
  modelCursor.close();
  unregisterCapture?.();
  unregisterCapture = null;
  if (rafId !== null) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
  if (localCanvas) {
    localCanvas.free();
    localCanvas = null;
  }
});

// After a watchdog respawn the new worker needs a new OffscreenCanvas: the
// canvas element is re-keyed (template) and transferred again.
watch(() => effectEngine?.generation.value, async () => {
  if (local) return;
  canvasTransferred = false;
  await nextTick();
  if (!canvasEl.value || !effectEngine) return;
  try {
    canvasEl.value.width = props.viewportWidth;
    canvasEl.value.height = props.viewportHeight;
    effectEngine.initCanvas(canvasEl.value.transferControlToOffscreen());
    canvasTransferred = true;
    syncState();
    // The new worker's canvas needs the complete scene.
    sceneEncoder.invalidate();
    syncFixtures();
  } catch (e) {
    console.error('[FixtureCanvas] re-transfer after respawn failed:', e);
  }
});

// ─── Watches ──────────────────────────────────────────────────────────────────────────────────
watch(() => props.fixtures.length, syncFixtures);
watch(() => props.selectedIds, syncSelected);
watch(() => [props.mutedIds, props.highlightIds, props.marks], syncFixtures);
watch(() => props.alwaysLabels, syncLabels);
// Edit mode changes which handles are drawn and hit-testable.
watch(() => props.editingId, syncFixtures);
// Handle focus drives the highlight ring.
watch(() => props.focusedHandle, syncFixtures, { deep: true });
// View face: the payload is projected per face, so rebuild it once per switch.
watch(face, () => {
  syncFace();
  syncFixtures();
});
// Resize: HTMLCanvas's width/height is frozen after transferControlToOffscreen,
// so push viewport changes to the worker which mutates OffscreenCanvas directly.
watch(() => [props.viewportWidth, props.viewportHeight], ([w, h]) => {
  if (local) {
    // Not transferred: the element's drawing buffer is resized directly.
    if (canvasEl.value) {
      canvasEl.value.width = w as number;
      canvasEl.value.height = h as number;
    }
    return;
  }
  effectEngine?.resizeCanvas(w as number, h as number);
});

// ─── Public API ───────────────────────────────────────────────────────────────────────────────
function syncRemoteSelections(entries: Array<{ id: string; r: number; g: number; b: number }>) {
  if (!effectEngine && !local) return;
  const json = JSON.stringify(entries);
  if (!local) effectEngine?.setCanvasRemoteSelections(json);
  if (localCanvas) localCanvas.set_remote_selections(json);
}

/**
 * Member mode of the effect timeline: members of the focused effect get the
 * selection yellow, selected non-members a nearly black outline. Empty lists end it.
 * Drawing only (the worker canvas); hit tests do not depend on it.
 */
function syncEffectFocus(focus: { members: string[]; dimmed: string[] }) {
  if (local) localCanvas?.set_effect_focus(JSON.stringify(focus));
  else effectEngine?.setCanvasEffectFocus(JSON.stringify(focus));
}

defineExpose({
  // Hit-tests run synchronously against the local WasmCanvas mirror.
  sync: (hint?: Iterable<Fixture>) => syncScene(hint),
  syncEffectFocus,
  draw: () => {}, // no-op: worker draws on its own tick
  syncRemoteSelections,
  hitTest: (x: number, y: number) => localCanvas?.hit_test(x, y),
  hitTestRotationZone: (x: number, y: number) => localCanvas?.hit_test_rotation_zone(x, y),
  /**
   * Every fixture under the point, nearest first (click-cycling through
   * overlapping fixtures in a view face). Falls back to the single nearest
   * hit while the WASM canvas has no `hit_test_stack` yet.
   */
  hitTestStack: (x: number, y: number): string[] => {
    const c = localCanvas as unknown as { hit_test_stack?: (x: number, y: number) => unknown } | null | undefined;
    if (typeof c?.hit_test_stack === 'function') {
      const ids = c.hit_test_stack(x, y);
      return Array.isArray(ids) ? ids.map(String) : [];
    }
    const hit = localCanvas?.hit_test(x, y);
    return hit ? [hit] : [];
  },
  /** Active kind handle under the point as `{ fixtureId, handleId }`. */
  hitTestHandle: (x: number, y: number) => {
    const hit = localCanvas?.hit_test_handle(x, y);
    if (!hit) return undefined;
    const sep = hit.indexOf('\u001f');
    return { fixtureId: hit.slice(0, sep), handleId: hit.slice(sep + 1) };
  },
  marqueeSelect: (sx: number, sy: number, ex: number, ey: number) => localCanvas?.marquee_select(sx, sy, ex, ey),
});
</script>

<template>
  <div class="relative w-full h-full pointer-events-none">
    <!-- width/height set imperatively before transferControlToOffscreen() —
         a reactive :width/:height binding would throw after transfer. -->
    <canvas
      :key="local ? 'local' : (effectEngine?.generation.value ?? 0)"
      ref="canvasEl"
      class="absolute inset-0 rounded-none mix-blend-screen"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount, watch, inject, nextTick } from 'vue';
import type { Fixture } from '~/utils/engine/core/fixture';
import { isCoveredBySelection } from '~/utils/engine/scene-tree';
import type { Interaction } from './composables/use-selection';
import type { Camera } from './composables/use-camera';
import type { EffectEngine } from '~/utils/engine/engine';
import { storeToRefs } from 'pinia';
import { useEngineStore } from '~/stores/engine-store';
import { useCanvasViewStore } from '~/stores/canvas-view-store';
import { kindCanvasFields } from '~/utils/kinds/kind-canvas';
import { canvasOrigin, canvasTransform } from '~/utils/views/canvas-projection';
import { VIEW_FACE_ID } from '~/utils/views/view-faces';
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

// ─── Sync: Fixture geometry + DMX channel indices (EXPENSIVE — JSON + R-Tree rebuild) ─────────
function syncFixtures() {
  if (!effectEngine && !local) return;

  const isSelected = (f: Fixture): boolean => isCoveredBySelection(f, props.selectedIds);
  const viewFace = face.value;

  const canvasFixtures = props.fixtures.map(f => {
    // Photometry payload for the Rust renderer — mirrors the canonical formula
    // in photometry.ts (additive colors, wheel LUTs, shutter gates, dimmers).
    const photo = (beamId?: string) => {
      const bp = f.getPhotometry(beamId);
      return {
        colorChannels: bp.colorAdd.map(c => ({ index: c.idx, r: c.r, g: c.g, b: c.b })),
        colorLuts: bp.colorLuts.map(c => ({ index: c.idx, lut: Array.from(c.lut) })),
        shutterChannels: bp.shutters.map(c => ({ index: c.idx, freq: Array.from(c.lut) })),
        dimmerIndices: bp.dimmers,
      };
    };
    const kind = f.kind
      ? kindCanvasFields(f, {
          editMode: props.editingId != null && f.id === props.editingId,
          focusedHandle: props.focusedHandle?.fixtureId === f.id ? props.focusedHandle.handleId : null,
          face: viewFace,
        })
      : null;
    // Projected origin + depth; the matrix maps the local footprint (incl.
    // beam localX/localY) onto the face. Beam `localZ` is not representable
    // in the 2×2 matrix and is ignored here.
    const origin = canvasOrigin(f, viewFace);
    return {
      id: String(f.id),
      name: String(f.name),
      worldX: origin.worldX,
      worldY: origin.worldY,
      width: f.fixtureSize?.x ?? 1,
      height: f.fixtureSize?.y ?? 1,
      transform: canvasTransform(f, viewFace),
      depth: origin.depth,
      selected: isSelected(f),
      muted: !!props.mutedIds?.has(f.id),
      highlighted: !!props.highlightIds?.has(f.id),
      mark: props.marks?.get(f.id) ?? 'none',
      svg: f.definition?.pixelmapper?.customSvg?.enabled ? (f.definition?.pixelmapper?.customSvg?.data ?? null) : null,
      channelStart: f.startAddress,
      ...photo(),
      beams: f.beams.map(b => ({
        id: String(b.id),
        localX: b.localX,
        localY: b.localY,
        svgElementId: f.definition?.pixelmapper?.customSvg?.headToElement?.[b.id] ?? null,
        ...photo(String(b.id)),
        // Kind beams: emitters in world pixels.
        ...(kind?.emittersByBeam.get(b.id) ?? {}),
      })),
      // Kind fixtures: AABB placement, body primitives, handles, edit mode.
      ...(kind
        ? { worldX: kind.worldX, worldY: kind.worldY, width: kind.width, height: kind.height,
            transform: kind.transform, depth: kind.depth,
            body: kind.body, handles: kind.handles, editMode: kind.editMode, focusedHandle: kind.focusedHandle }
        : {}),
    };
  });

  const json = JSON.stringify(canvasFixtures);
  if (!local) effectEngine?.syncCanvasFixtures(json);
  if (localCanvas) {
    try { localCanvas.sync_fixtures(json); } catch (err) {
      console.error('rs-engine-canvas (local) sync_fixtures failed:', err);
    }
  }
}

// ─── Sync: Selection state only (CHEAP — no JSON, no R-Tree rebuild) ──────────────────────────
function syncSelected() {
  if (!effectEngine && !local) return;
  const arr = props.fixtures
    .filter(f => isCoveredBySelection(f, props.selectedIds))
    .map(f => String(f.id));
  if (!local) effectEngine?.setCanvasSelected(arr);
  if (localCanvas) localCanvas.set_selected(arr);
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
      try { localCanvas.draw(buf.length ? buf : EMPTY_DMX, performance.now() - t0); } catch (err) {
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
  sync: syncFixtures,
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

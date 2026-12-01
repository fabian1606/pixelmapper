import initWasm, * as coreModule from 'rs-engine-core';
import { WasmEngine } from 'rs-engine-core';
import wasmUrl from 'rs-engine-core/rs_engine_core_bg.wasm?url';
import initCanvasWasm, * as canvasModule from 'rs-engine-canvas';
import { WasmCanvas } from 'rs-engine-canvas';
import canvasWasmUrl from 'rs-engine-canvas/rs_engine_canvas_bg.wasm?url';
import { WorkerPluginBridge } from '~/utils/plugins/worker-bridge';
import { CanvasFrameScheduler, drawCanvasFrame } from './canvas-frame';
import { checkEngineModules, ENGINE_REBUILD_HINT, type EngineFailure } from './engine-abi';
import { PreviewThrottle } from './preview-throttle';
import { PreviewBufferPool } from './preview-buffer-pool';
import type { SinkAssignment } from './engine-host';
import { SinkRuntime } from './sinks/sink-runtime';

// Modifier plugins run through this bridge (rs-engine-core's JS runtime).
const bridge = new WorkerPluginBridge(event => (self as unknown as Worker).postMessage(event));
bridge.install();

let engine: WasmEngine | null = null;
let canvas: WasmCanvas | null = null;
let canvasReady = false;
let offscreen: OffscreenCanvas | null = null;
/** Base tempo (the music); the speed multiplier is applied in the engine. */
let bpm = 120;
let clockEpoch = Date.now();
let lastTime = Date.now();
let renderHandle: ReturnType<typeof setInterval> | null = null;
// Live-value signature requests: flat (group index, signature id) pairs.
let signatureRequests: Uint32Array = new Uint32Array(0);
let signatureGeneration = 0;
/** Non-fatal failures already reported (each message once). */
const reportedFailures = new Set<string>();
/** Preview pacing (ADR 0005 D3): ack-driven, capped at ~60 Hz. */
const previews = new PreviewThrottle();
/**
 * Preview buffers the main thread handed back with its acks: a preview is
 * copied into one of them instead of a fresh 1 MB buffer per frame (at 1M
 * channels ~60 MB/s of new external memory forced full GCs of the main
 * thread's heap).
 */
const previewBuffers = new PreviewBufferPool();
/**
 * Output sinks of the connectors (ADR 0005 D2/D5): executed here for every
 * rendered frame, on worker-owned sockets; status events go to the host.
 */
const sinkRuntime = new SinkRuntime({ emit: event => (self as unknown as Worker).postMessage(event) });
/** Interval of the low-rate heartbeat (watchdog liveness while no previews flow). */
const HEARTBEAT_INTERVAL_MS = 250;
let lastHeartbeat = 0;

/**
 * Messages whose handling runs no plugin code but may take long at scale
 * (layout sync, engine reset, WebGL set-up, canvas scene builds). They are
 * announced to the watchdog (`announced`); `dispatch` only from
 * `LONG_PACKET_BYTES` on (small packets are fast and frequent).
 */
const LONG_MESSAGES = new Set(['dispatch', 'reset', 'canvas.init', 'canvas.sync_scene', 'canvas.patch_scene', 'canvas.move_scene', 'canvas.set_world']);
const LONG_PACKET_BYTES = 256 * 1024;

/**
 * Runs a long task without plugin code between `busy` / `idle` notices: the
 * watchdog then allows a long silence (a canvas draw that waits for a busy
 * GPU process, a full layout sync) instead of respawning the worker, while
 * the render tick (plugin code) stays under the normal stall limit.
 */
function announced(fn: () => void): void {
  (self as unknown as Worker).postMessage({ type: 'busy' });
  try { fn(); }
  finally { (self as unknown as Worker).postMessage({ type: 'idle' }); }
}

/** True when handling `e` is announced to the watchdog (see `LONG_MESSAGES`). */
function isLongMessage(e: MessageEvent): boolean {
  const m = e.data as { type: string; data?: ArrayBuffer };
  if (!LONG_MESSAGES.has(m.type)) return false;
  return m.type !== 'dispatch' || (m.data?.byteLength ?? 0) >= LONG_PACKET_BYTES;
}

/** Handles one message, announced when it may take long. */
function receive(e: MessageEvent): void {
  if (isLongMessage(e)) announced(() => handleMessage(e));
  else handleMessage(e);
}

/** Reports a failure to the main thread (fatal ones also stop the engine). */
function reportFailure(failure: EngineFailure): void {
  if (!failure.fatal) {
    if (reportedFailures.has(failure.message)) return;
    reportedFailures.add(failure.message);
  }
  console.error(`[worker] engine ${failure.kind} failure:`, failure.message);
  (self as unknown as Worker).postMessage({ type: 'engine-error', failure });
}

function tick() {
  if (!engine) return;
  try {
    renderFrame(engine);
  }
  catch (e) {
    // Reported once; the watchdog respawns the worker if no frames follow.
    reportFailure({ kind: 'render', message: `Engine render failed: ${String(e)}`, fatal: false });
  }
}

/** Renders one frame, runs the sinks, draws the canvas and posts the preview. */
function renderFrame(engine: WasmEngine) {
  try { performance.mark('worker.tick.start'); } catch {}
  const now = Date.now();
  const elapsed = now - clockEpoch;
  const delta = now - lastTime;
  lastTime = now;
  // Tempo changes are recorded on the beat clock at the current clock time.
  engine.set_bpm_at(bpm, elapsed);
  // Wall clock for the output layers (highlight blink phase, ADR 0005 D1).
  engine.set_wall_clock(now);
  engine.render(elapsed, delta);
  const view = engine.get_dmx_view();
  // Tempo layers of this frame (main thread extrapolates from them):
  // effective beat, base beat (music), speed time and the active multiplier.
  const clock = {
    beatTime: engine.beat_time(elapsed),
    baseBeat: engine.base_beat_time(elapsed),
    speedTimeMs: engine.speed_time(elapsed),
    speed: engine.speed(),
  };

  // Final output (overrides + highlight applied in the engine); the main
  // thread never modifies it. 1) Real-time sinks, sent right here in the
  // tick (D5) — independent of the main thread.
  sinkRuntime.frame(view, now);

  // The canvas draws on the next animation frame in its own task (output
  // never waits for it; frames are skipped while it is behind).
  if (canvasReady && canvas) {
    canvasElapsed = elapsed;
    canvasFrames.requestFrame();
  }

  // 2) Previews for the UI and the legacy connectors (D3). Only a preview
  //    that is actually posted is built (DMX copy + signature readback).
  lastFrame = { elapsed, clock };
  frameStale = false;
  if (previews.due(now)) {
    postPreview(buildPreview(engine, view, elapsed, clock));
    previews.posted(now);
    previewPending = false;
  }
  else if (previews.awaitingAck) {
    // Latest wins: remember that this frame is unsent; it is built from the
    // engine's still-current output as soon as the ack arrives, instead of
    // waiting for the next tick (no copy per skipped tick).
    previewPending = true;
  }

  // 3) Heartbeat: cheap liveness signal for the watchdog, also while
  //    previews wait for an ack from a busy main thread.
  if (now - lastHeartbeat >= HEARTBEAT_INTERVAL_MS) {
    lastHeartbeat = now;
    (self as unknown as Worker).postMessage({ type: 'heartbeat' });
  }

  try {
    performance.mark('worker.tick.end');
    performance.measure('worker.tick', 'worker.tick.start', 'worker.tick.end');
  } catch {}
}

/** Engine clock of the latest frame the canvas draws. */
let canvasElapsed = 0;
/** Draws the latest engine output into the OffscreenCanvas, once per display frame. */
const canvasFrames = new CanvasFrameScheduler(() => {
  // Announced: WebGL calls can block on a busy GPU process for seconds.
  const target = canvas;
  const source = engine;
  if (canvasReady && target && source) announced(() => drawCanvasFrame(target, source.get_dmx_view(), canvasElapsed));
});

/** A preview message ready to post, with its transferables. */
interface PreviewMessage {
  message: Record<string, unknown>;
  transfer: Transferable[];
}

/**
 * True when the newest rendered frame was skipped while the previous preview
 * waited for its ack: it is posted when the ack arrives (latest wins).
 */
let previewPending = false;
/** Clock of the newest rendered frame (its DMX is `engine.get_dmx_view()` until the next render). */
let lastFrame: { elapsed: number; clock: Record<string, number> } | null = null;
/**
 * True when a message since the last render may have changed what the
 * engine's output buffers hold (packets can resize or clear them, a reset
 * replaces the engine, new signature requests): a pending preview then waits
 * for the next tick instead of being built from those buffers on the ack.
 */
let frameStale = true;
/** Messages that set `frameStale`. */
const OUTPUT_CHANGING_MESSAGES = new Set(['dispatch', 'modifiers-sync', 'reset', 'signatures-request', 'plugin-load', 'plugin-unload', 'plugins-suspend']);

/**
 * Preview path (D3): the final frame with its clock and signature tuples
 * (copied now, so it stays valid after later renders).
 */
function buildPreview(engine: WasmEngine, view: Uint8Array, elapsed: number, clock: Record<string, number>): PreviewMessage {
  const dmx = previewBuffers.copy(view);
  if (signatureRequests.length > 0) {
    // Requested signature tuples (3 f32 each) travel with the preview.
    const values = engine.read_signatures(signatureRequests);
    return {
      message: { type: 'preview', dmx, elapsedMs: elapsed, clock, signatures: { generation: signatureGeneration, values } },
      transfer: [dmx.buffer, values.buffer],
    };
  }
  return { message: { type: 'preview', dmx, elapsedMs: elapsed, clock }, transfer: [dmx.buffer] };
}

/**
 * Posts a preview — at most once per display frame and only after the main
 * thread acknowledged the previous one (`PreviewThrottle`).
 */
function postPreview(preview: PreviewMessage) {
  (self as unknown as Worker).postMessage(preview.message, preview.transfer);
}

/**
 * Captures the editor canvas as PNG (agent `screenshot` view "canvas"):
 * draws a fresh frame and encodes it in the same task, before the WebGL
 * drawing buffer is presented and cleared.
 */
function captureCanvas(requestId: number) {
  const reply = (payload: Record<string, unknown>, transfer: Transferable[] = []) =>
    (self as unknown as Worker).postMessage({ type: 'canvas.captured', requestId, ...payload }, transfer);
  if (!canvasReady || !canvas || !offscreen || !engine) {
    reply({ error: 'editor canvas is not initialized' });
    return;
  }
  try {
    const target = canvas;
    const dmx = engine.get_dmx_view();
    announced(() => drawCanvasFrame(target, dmx, Date.now() - clockEpoch));
    offscreen.convertToBlob({ type: 'image/png' })
      .then(blob => blob.arrayBuffer())
      .then(buffer => reply({ png: buffer }, [buffer]))
      .catch(e => reply({ error: String(e) }));
  }
  catch (e) {
    reply({ error: String(e) });
  }
}

async function init() {
  try {
    // Init both WASM modules in parallel.
    await Promise.all([initWasm({ module_or_path: wasmUrl }), initCanvasWasm({ module_or_path: canvasWasmUrl })]);
  }
  catch (e) {
    reportFailure({ kind: 'load', message: `Engine WASM failed to load: ${String(e)}. ${ENGINE_REBUILD_HINT}`, fatal: true });
    return;
  }
  // Handshake: a stale or foreign build would parse newer packets as empty
  // and render black without any error.
  const mismatch = checkEngineModules(coreModule as unknown as Record<string, unknown>, canvasModule as unknown as Record<string, unknown>);
  if (mismatch) {
    reportFailure({ kind: 'abi', message: `${mismatch} ${ENGINE_REBUILD_HINT}`, fatal: true });
    return;
  }
  engine = new WasmEngine();
  engine.reset_clock(bpm);
  canvas = new WasmCanvas();
  lastTime = Date.now();
  renderHandle = setInterval(tick, 16);
  (self as unknown as Worker).postMessage({ type: 'ready' });
  // Handle everything that arrived during start-up, in order (a respawned
  // worker receives the full replay and the new OffscreenCanvas right away).
  initialized = true;
  for (const e of pending.splice(0)) receive(e);
}

/** Messages received before the WASM modules were ready. */
const pending: MessageEvent[] = [];
let initialized = false;

self.onmessage = (e: MessageEvent) => {
  if (!initialized) pending.push(e);
  else receive(e);
};

/** Handles one message from the main thread (engine ready). */
function handleMessage(e: MessageEvent) {
  const m = e.data as {
    type: string;
    packetType?: number;
    data?: ArrayBuffer;
    bpm?: number;
    epoch?: number;
    tapMs?: number;
    speed?: number;
    // plugin messages
    hash?: string;
    wasm?: ArrayBuffer;
    plugins?: string[];
    packet?: ArrayBuffer;
    hashes?: string[];
    /** `preview-ack`: an older preview's buffer handed back for reuse. */
    buffer?: ArrayBuffer;
    // live-value signature requests
    requests?: Uint32Array;
    generation?: number;
    // output sinks
    sinks?: SinkAssignment[];
    url?: string;
    port?: MessagePort;
    // canvas messages
    offscreen?: OffscreenCanvas;
    json?: string;
    /** Scene payload of `canvas.sync_scene` / `canvas.patch_scene`. */
    payload?: Uint8Array;
    cameraX?: number; cameraY?: number; cameraScale?: number;
    viewportW?: number; viewportH?: number;
    worldW?: number; worldH?: number;
    /** View face id (`canvas.set_face`). */
    faceId?: number;
    marqueeActive?: boolean; marqueeSx?: number; marqueeSy?: number; marqueeEx?: number; marqueeEy?: number;
    /** Selection change by record key (`canvas.set_selected_keys`). */
    added?: Uint32Array; removed?: Uint32Array; reset?: boolean;
    requestId?: number;
  };
  if (OUTPUT_CHANGING_MESSAGES.has(m.type)) frameStale = true;
  switch (m.type) {
    case 'dispatch':
      if (engine && m.packetType !== undefined && m.data) {
        if (engine.dispatch(m.packetType, new Uint8Array(m.data)) < 0) {
          // A 0-byte payload is a sender bug (packet never built), not a stale
          // engine build: report it as such instead of a format mismatch.
          const message = m.data.byteLength === 0
            ? `Engine received an empty packet 0x${m.packetType.toString(16)} (packet was never built).`
            : `Engine rejected packet 0x${m.packetType.toString(16)} (format mismatch?). ${ENGINE_REBUILD_HINT}`;
          reportFailure({ kind: 'dispatch', message, fatal: false });
        }
      }
      break;
    case 'bpm':
      if (m.bpm !== undefined) bpm = m.bpm;
      break;
    case 'epoch':
      if (m.epoch !== undefined) {
        clockEpoch = m.epoch;
        lastTime = Date.now();
        // New epoch → the beat clock restarts at the current tempo.
        engine?.reset_clock(bpm);
      }
      break;
    case 'speed':
      // Switches on the next common beat (engine speed layer).
      if (m.speed !== undefined) engine?.request_speed(m.speed, Date.now() - clockEpoch);
      break;
    case 'beat-align':
      // Tap (wall clock) → nudge the beat grid onto it, starting now.
      if (m.tapMs !== undefined) engine?.align_beat(m.tapMs - clockEpoch, Date.now() - clockEpoch);
      break;
    case 'plugin-load':
      if (m.hash && m.wasm) {
        try {
          bridge.load(m.hash, m.wasm);
          engine?.retry_disabled();
        } catch (e) {
          (self as unknown as Worker).postMessage({ type: 'plugin-error', instance: -1, hash: m.hash, message: String(e), reason: 'trap' });
        }
      }
      break;
    case 'plugin-unload':
      if (m.hash) bridge.unload(m.hash);
      break;
    case 'plugins-suspend':
      bridge.setSuspended(m.hashes ?? []);
      engine?.retry_disabled();
      break;
    case 'modifiers-sync':
      if (engine && m.packet) {
        bridge.setTable(m.plugins ?? []);
        if (engine.dispatch(0x16, new Uint8Array(m.packet)) < 0) {
          reportFailure({ kind: 'dispatch', message: `Engine rejected the modifiers packet (format mismatch?). ${ENGINE_REBUILD_HINT}`, fatal: false });
        }
      }
      break;
    case 'preview-ack':
      // The main thread hands back an older preview's buffer for reuse.
      if (m.buffer instanceof ArrayBuffer) previewBuffers.give(m.buffer);
      // The main thread consumed the last preview; the next one may go out.
      // The skipped newest frame is still the engine's output (nothing
      // rendered or changed it since), so it is built only now.
      previews.ack();
      if (previewPending && !frameStale && engine && lastFrame) {
        const now = Date.now();
        if (previews.due(now)) {
          postPreview(buildPreview(engine, engine.get_dmx_view(), lastFrame.elapsed, lastFrame.clock));
          previews.posted(now);
          previewPending = false;
        }
      }
      break;
    case 'sinks':
      sinkRuntime.setSinks(m.sinks ?? []);
      break;
    case 'socket.open':
      // A connector's relay to a worker-owned WebSocket (API 1.10 `sinkSockets`).
      if (m.url && m.port) sinkRuntime.openSocket(m.url, m.port);
      break;
    case 'signatures-request':
      signatureRequests = m.requests ?? new Uint32Array(0);
      signatureGeneration = m.generation ?? 0;
      break;
    case 'reset':
      if (renderHandle) { clearInterval(renderHandle); renderHandle = null; }
      // Free the old engine now: left to its finalizer, its tables (hundreds
      // of MB at 1M channels) would still occupy the WASM memory while the
      // new project's tables are built next to them.
      engine?.free();
      engine = new WasmEngine();
      engine.reset_clock(bpm);
      lastTime = Date.now();
      previews.reset();
      previewPending = false;
      lastFrame = null;
      renderHandle = setInterval(tick, 16);
      break;
    case 'canvas.init':
      if (canvas && m.offscreen) {
        try {
          offscreen = m.offscreen;
          canvas.init_gl(m.offscreen as unknown as HTMLCanvasElement);
          canvasReady = true;
        } catch (e) {
          console.error('[worker] canvas.init_gl failed:', e);
        }
      }
      break;
    case 'canvas.resize':
      if (offscreen && m.viewportW !== undefined && m.viewportH !== undefined) {
        offscreen.width = m.viewportW;
        offscreen.height = m.viewportH;
      }
      break;
    case 'canvas.sync_scene':
      if (canvas && m.payload) {
        try { canvas.sync_scene(m.payload); } catch (e) { console.error('[worker] sync_scene:', e); }
      }
      break;
    case 'canvas.patch_scene':
      if (canvas && m.payload) {
        try { canvas.patch_scene(m.payload); } catch (e) { console.error('[worker] patch_scene:', e); }
      }
      break;
    case 'canvas.set_camera':
      if (canvas && m.cameraX !== undefined) {
        canvas.set_camera(m.cameraX, m.cameraY!, m.cameraScale!);
      }
      break;
    case 'canvas.set_viewport':
      if (canvas && m.viewportW !== undefined) {
        canvas.set_viewport(m.viewportW, m.viewportH!);
      }
      break;
    case 'canvas.set_world':
      if (canvas && m.worldW !== undefined) {
        canvas.set_world(m.worldW, m.worldH!);
      }
      break;
    case 'canvas.set_face':
      // View face of the editor canvas (side faces draw a ground line).
      if (canvas && m.faceId !== undefined) {
        canvas.set_face(m.faceId);
      }
      break;
    case 'canvas.set_marquee':
      if (canvas) {
        canvas.set_marquee(m.marqueeActive!, m.marqueeSx!, m.marqueeSy!, m.marqueeEx!, m.marqueeEy!);
      }
      break;
    case 'canvas.move_scene':
      if (canvas && m.payload) {
        try { canvas.move_scene(m.payload); } catch (e) { console.error('[worker] move_scene:', e); }
      }
      break;
    case 'canvas.set_selected_keys':
      if (canvas && m.added && m.removed) canvas.set_selected_keys(m.added, m.removed, !!m.reset);
      break;
    case 'canvas.capture':
      captureCanvas(m.requestId ?? 0);
      break;
    case 'canvas.set_remote_selections':
      if (canvas && m.json !== undefined) {
        canvas.set_remote_selections(m.json);
      }
      break;
    case 'canvas.set_effect_focus':
      // Member mode of the effect timeline: effect members / dimmed selection.
      if (canvas && m.json !== undefined) {
        canvas.set_effect_focus(m.json);
      }
      break;
  }
}

init();

/**
 * Editor-canvas worker of the desktop app (ADR 0005 D6, P5).
 *
 * In the desktop app `rs-engine-core` runs natively, so the WASM engine
 * worker is not started. The editor canvas keeps being drawn by
 * `rs-engine-canvas` in a webview worker (WebGL into the transferred
 * `OffscreenCanvas`), fed by the engine's previews instead of by a local
 * engine: every `frame` message (one per preview) is drawn once.
 *
 * The canvas messages are the canvas half of `engine-worker.ts` (same
 * types and payloads, so `EffectEngine`'s canvas helpers work unchanged).
 */
import initCanvasWasm, { WasmCanvas } from 'rs-engine-canvas';
import canvasWasmUrl from 'rs-engine-canvas/rs_engine_canvas_bg.wasm?url';
import { ENGINE_REBUILD_HINT, REQUIRED_CANVAS_METHODS, type EngineFailure } from '../../utils/engine/engine-abi';
import { CanvasFrameScheduler, drawCanvasFrame } from '../../utils/engine/canvas-frame';

const post = (message: Record<string, unknown>, transfer: Transferable[] = []) =>
  (self as unknown as Worker).postMessage(message, transfer);

let canvas: WasmCanvas | null = null;
let canvasReady = false;
let offscreen: OffscreenCanvas | null = null;
/** Latest preview DMX and its engine clock (redrawn on capture). */
let lastDmx: Uint8Array = new Uint8Array(512);
let lastElapsedMs = 0;

/** Messages received before the canvas WASM was ready. */
const pending: MessageEvent[] = [];
let initialized = false;

/** Reports a canvas failure (non-fatal for the engine: light output is unaffected). */
function reportFailure(failure: EngineFailure): void {
  console.error(`[canvas-worker] ${failure.kind} failure:`, failure.message);
  post({ type: 'canvas.error', failure });
}

/** Draws the latest preview, at most once per display frame (previews arriving while it is behind are skipped). */
const frames = new CanvasFrameScheduler(() => {
  if (canvasReady && canvas) drawCanvasFrame(canvas, lastDmx, lastElapsedMs);
});

/**
 * Captures the canvas as PNG (agent `screenshot` view "canvas"): draws the
 * latest preview and encodes it in the same task, before the WebGL drawing
 * buffer is presented and cleared.
 */
function capture(requestId: number): void {
  const reply = (payload: Record<string, unknown>, transfer: Transferable[] = []) =>
    post({ type: 'canvas.captured', requestId, ...payload }, transfer);
  if (!canvasReady || !canvas || !offscreen) {
    reply({ error: 'editor canvas is not initialized' });
    return;
  }
  try {
    drawCanvasFrame(canvas, lastDmx, lastElapsedMs);
    offscreen.convertToBlob({ type: 'image/png' })
      .then(blob => blob.arrayBuffer())
      .then(buffer => reply({ png: buffer }, [buffer]))
      .catch(e => reply({ error: String(e) }));
  }
  catch (e) {
    reply({ error: String(e) });
  }
}

async function init(): Promise<void> {
  try {
    await initCanvasWasm({ module_or_path: canvasWasmUrl });
  }
  catch (e) {
    reportFailure({ kind: 'load', message: `Editor canvas WASM failed to load: ${String(e)}. ${ENGINE_REBUILD_HINT}`, fatal: false });
    return;
  }
  const proto = WasmCanvas.prototype as unknown as Record<string, unknown>;
  const missing = REQUIRED_CANVAS_METHODS.filter(m => typeof proto[m] !== 'function');
  if (missing.length > 0) {
    reportFailure({ kind: 'abi', message: `Engine build does not match the app: WasmCanvas lacks ${missing.join(', ')}. ${ENGINE_REBUILD_HINT}`, fatal: false });
    return;
  }
  canvas = new WasmCanvas();
  initialized = true;
  for (const e of pending.splice(0)) handleMessage(e);
}

self.onmessage = (e: MessageEvent) => {
  if (!initialized) pending.push(e);
  else handleMessage(e);
};

/** Message payload fields (union of all message types). */
interface CanvasMessage {
  type: string;
  dmx?: ArrayBuffer;
  elapsedMs?: number;
  offscreen?: OffscreenCanvas;
  json?: string;
  /** Scene payload of `canvas.sync_scene` / `canvas.patch_scene`. */
  payload?: Uint8Array;
  cameraX?: number; cameraY?: number; cameraScale?: number;
  viewportW?: number; viewportH?: number;
  worldW?: number; worldH?: number;
  faceId?: number;
  marqueeActive?: boolean; marqueeSx?: number; marqueeSy?: number; marqueeEx?: number; marqueeEy?: number;
  /** Selection change by record key (`canvas.set_selected_keys`). */
  added?: Uint32Array; removed?: Uint32Array; reset?: boolean;
  requestId?: number;
}

/** Handles one message (canvas WASM ready). */
function handleMessage(e: MessageEvent): void {
  const m = e.data as CanvasMessage;
  if (!canvas) return;
  switch (m.type) {
    case 'frame':
      // One preview of the native engine: drawn on the next display frame.
      if (m.dmx) {
        // The replaced frame was never drawn or is drawn already: hand its buffer back for reuse.
        if (lastDmx && lastDmx.byteLength > 0) (self as unknown as Worker).postMessage({ type: 'frame.buffer', buffer: lastDmx.buffer }, [lastDmx.buffer as ArrayBuffer]);
        lastDmx = new Uint8Array(m.dmx);
        lastElapsedMs = m.elapsedMs ?? 0;
        frames.requestFrame();
      }
      break;
    case 'canvas.init':
      if (m.offscreen) {
        try {
          offscreen = m.offscreen;
          canvas.init_gl(m.offscreen as unknown as HTMLCanvasElement);
          canvasReady = true;
        }
        catch (err) {
          console.error('[canvas-worker] init_gl failed:', err);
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
      if (m.payload) {
        try { canvas.sync_scene(m.payload); }
        catch (err) { console.error('[canvas-worker] sync_scene:', err); }
      }
      break;
    case 'canvas.patch_scene':
      if (m.payload) {
        try { canvas.patch_scene(m.payload); }
        catch (err) { console.error('[canvas-worker] patch_scene:', err); }
      }
      break;
    case 'canvas.set_camera':
      if (m.cameraX !== undefined) canvas.set_camera(m.cameraX, m.cameraY!, m.cameraScale!);
      break;
    case 'canvas.set_viewport':
      if (m.viewportW !== undefined) canvas.set_viewport(m.viewportW, m.viewportH!);
      break;
    case 'canvas.set_world':
      if (m.worldW !== undefined) canvas.set_world(m.worldW, m.worldH!);
      break;
    case 'canvas.set_face':
      if (m.faceId !== undefined) canvas.set_face(m.faceId);
      break;
    case 'canvas.set_marquee':
      canvas.set_marquee(m.marqueeActive!, m.marqueeSx!, m.marqueeSy!, m.marqueeEx!, m.marqueeEy!);
      break;
    case 'canvas.move_scene':
      if (m.payload) {
        try { canvas.move_scene(m.payload); }
        catch (err) { console.error('[canvas-worker] move_scene:', err); }
      }
      break;
    case 'canvas.set_selected_keys':
      if (m.added && m.removed) canvas.set_selected_keys(m.added, m.removed, !!m.reset);
      break;
    case 'canvas.set_remote_selections':
      if (m.json !== undefined) canvas.set_remote_selections(m.json);
      break;
    case 'canvas.set_effect_focus':
      if (m.json !== undefined) canvas.set_effect_focus(m.json);
      break;
    case 'canvas.capture':
      capture(m.requestId ?? 0);
      break;
  }
}

void init();

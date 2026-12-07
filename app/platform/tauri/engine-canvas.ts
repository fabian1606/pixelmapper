/**
 * Editor canvas of the desktop engine host (ADR 0005 D6, P5): an
 * `EngineCanvasHost` over a webview worker that runs only
 * `rs-engine-canvas` (`engine-canvas-worker.ts`) and is fed by previews.
 *
 * The worker is created on the first `init` (no editor canvas → no
 * worker). Canvas messages are cached by type, like the web host does, so
 * `restart()` (after `engine.respawned`, when `FixtureCanvas` transfers a
 * fresh `OffscreenCanvas`) brings a new worker to the same state.
 */
import type { EngineCanvasHost, EngineEvent } from '../../utils/engine/engine-host';
import type { EngineFailure } from '../../utils/engine/engine-abi';
import { PreviewBufferPool } from '../../utils/engine/preview-buffer-pool';

/** The part of `Worker` the canvas host uses (tests inject a fake). */
export interface CanvasWorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((e: MessageEvent) => void) | null;
  onerror: ((e: ErrorEvent) => void) | null;
}

/** Creates the canvas worker (the literal `new URL` lets Vite bundle it). */
function spawnCanvasWorker(): CanvasWorkerLike {
  return new Worker(new URL('./engine-canvas-worker.ts', import.meta.url), { type: 'module' }) as unknown as CanvasWorkerLike;
}

/** Messages the canvas worker posts. */
type CanvasWorkerMessage =
  | { type: 'canvas.captured'; requestId: number; png?: ArrayBuffer; error?: string }
  | { type: 'canvas.error'; failure: EngineFailure }
  /** A drawn frame's DMX buffer handed back for reuse. */
  | { type: 'frame.buffer'; buffer: ArrayBuffer };

export class PreviewCanvasHost implements EngineCanvasHost {
  private worker: CanvasWorkerLike | null = null;
  /** True after `init`: previews are forwarded only while a canvas exists. */
  private hasCanvas = false;
  /** Latest payload per canvas message type (replayed into a new worker). */
  private readonly state = new Map<string, Record<string, unknown>>();
  private readonly captures = new Map<number, { resolve: (b: Blob) => void; reject: (e: Error) => void }>();
  private captureSeq = 0;
  /** DMX buffers the canvas worker handed back (reused for the next frames). */
  private readonly frameBuffers = new PreviewBufferPool();

  /**
   * @param report Reports canvas failures (as non-fatal `engine.failed`).
   * @param spawn Worker factory (tests).
   */
  constructor(
    private readonly report: (event: EngineEvent) => void,
    private readonly spawn: () => CanvasWorkerLike = spawnCanvasWorker,
  ) {}

  /** Transfers an `OffscreenCanvas` (starting the worker first) and replays the canvas state. */
  init(offscreen: OffscreenCanvas): void {
    const w = this.ensureWorker();
    w.postMessage({ type: 'canvas.init', offscreen }, [offscreen as unknown as Transferable]);
    for (const [type, payload] of this.state) w.postMessage({ type, ...payload });
    this.hasCanvas = true;
  }

  /** Sends one canvas message; the latest payload per type is kept. */
  post(type: string, payload: Record<string, unknown>): void {
    this.state.set(type, payload);
    this.worker?.postMessage({ type, ...payload });
  }

  /** Sends one canvas message without keeping it (scene patches). */
  send(type: string, payload: Record<string, unknown>): void {
    this.worker?.postMessage({ type, ...payload });
  }

  /** Captures the canvas as PNG; rejects after `timeoutMs` or without a canvas. */
  capture(timeoutMs = 3_000): Promise<Blob> {
    const worker = this.worker;
    if (!worker || !this.hasCanvas) return Promise.reject(new Error('editor canvas is not initialized'));
    const requestId = ++this.captureSeq;
    return new Promise<Blob>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.captures.delete(requestId);
        reject(new Error('editor canvas capture timed out'));
      }, timeoutMs);
      this.captures.set(requestId, {
        resolve: (b) => { clearTimeout(timer); resolve(b); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      worker.postMessage({ type: 'canvas.capture', requestId });
    });
  }

  /**
   * Draws one preview. `dmx` is copied (the preview's buffer stays with
   * its other consumers) and the copy is transferred.
   */
  draw(dmx: Uint8Array, elapsedMs: number): void {
    if (!this.worker || !this.hasCanvas) return;
    // A buffer the worker handed back when one fits (no new 1 MB per frame).
    const copy = this.frameBuffers.copy(dmx);
    this.worker.postMessage({ type: 'frame', dmx: copy.buffer, elapsedMs }, [copy.buffer]);
  }

  /**
   * Replaces the worker (engine respawned): the next `init` brings a fresh
   * `OffscreenCanvas`; pending captures are rejected.
   */
  restart(): void {
    if (!this.worker) return;
    this.worker.terminate();
    this.worker = null;
    this.hasCanvas = false;
    for (const [, pending] of this.captures) pending.reject(new Error('editor canvas restarted'));
    this.captures.clear();
  }

  /** Ends the worker (page unload). */
  dispose(): void {
    this.restart();
  }

  /** The running worker, created on first use. */
  private ensureWorker(): CanvasWorkerLike {
    if (this.worker) return this.worker;
    const w = this.spawn();
    w.onmessage = e => this.handleMessage(e.data as CanvasWorkerMessage);
    w.onerror = (e) => {
      console.error('[engine-canvas] worker error:', e);
      const detail = e.message ? `: ${e.message}` : '';
      this.report({ type: 'engine.failed', failure: { kind: 'load', message: `Editor canvas worker failed to start${detail}.`, fatal: false } });
    };
    this.worker = w;
    return w;
  }

  /** Routes one worker message. */
  private handleMessage(m: CanvasWorkerMessage): void {
    if (m.type === 'frame.buffer') {
      this.frameBuffers.give(m.buffer);
      return;
    }
    if (m.type === 'canvas.error') {
      this.report({ type: 'engine.failed', failure: m.failure });
      return;
    }
    const pending = this.captures.get(m.requestId);
    if (!pending) return;
    this.captures.delete(m.requestId);
    if (m.png) pending.resolve(new Blob([m.png], { type: 'image/png' }));
    else pending.reject(new Error(m.error ?? 'editor canvas capture failed'));
  }
}

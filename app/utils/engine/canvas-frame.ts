/**
 * Drawing the editor canvas (`rs-engine-canvas`) from a DMX buffer, shared
 * by the engine worker, the desktop canvas worker and local embedded views.
 *
 * - `drawCanvasFrame` copies only the DMX range the visible fixtures read
 *   into the canvas's own buffer (`prepare_frame` → `dmx_input` →
 *   `render_prepared`) instead of the whole buffer per frame.
 * - `CanvasFrameScheduler` draws on the next animation frame in its own
 *   task, at most once per display frame: the output tick only requests a
 *   frame, so a slow canvas can delay it by one canvas frame at most and
 *   frames are skipped (latest wins) while the canvas is behind.
 */

/** The `WasmCanvas` methods a frame needs. */
export interface CanvasFrameTarget {
  prepare_frame(): Uint32Array;
  dmx_input(len: number): Uint8Array;
  render_prepared(elapsedMs: number): void;
}

/** Plans, fills the needed DMX range and draws one canvas frame. */
export function drawCanvasFrame(canvas: CanvasFrameTarget, dmx: Uint8Array, elapsedMs: number): void {
  const range = canvas.prepare_frame();
  const lo = range[0] ?? 0;
  const hi = Math.min(range[1] ?? 0, dmx.length);
  // Re-fetched every frame (a WASM memory growth detaches older views) and
  // always sized to the buffer, so channels past a shrunk buffer read 0.
  const input = canvas.dmx_input(dmx.length);
  if (hi > lo) input.set(dmx.subarray(lo, hi), lo);
  canvas.render_prepared(elapsedMs);
}

/** Schedules a callback on the next display frame (fallback: a macrotask). */
type FrameRequest = (cb: () => void) => void;

/** The worker's / window's requestAnimationFrame, if any. */
function defaultRequest(): FrameRequest {
  const g = globalThis as { requestAnimationFrame?: (cb: () => void) => number };
  if (typeof g.requestAnimationFrame === 'function') return cb => g.requestAnimationFrame!(cb);
  return cb => setTimeout(cb, 0);
}

/** Coalesces draw requests into at most one draw per display frame. */
export class CanvasFrameScheduler {
  private pending = false;

  /**
   * @param draw Draws the latest state (errors are caught and logged).
   * @param request Frame source (tests inject one).
   */
  constructor(
    private readonly draw: () => void,
    private readonly request: FrameRequest = defaultRequest(),
  ) {}

  /** Requests a draw on the next frame (no-op while one is pending). */
  requestFrame(): void {
    if (this.pending) return;
    this.pending = true;
    this.request(() => {
      this.pending = false;
      try { this.draw(); }
      catch (e) { console.error('[canvas] draw failed:', e); }
    });
  }
}

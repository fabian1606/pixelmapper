/**
 * Recycled preview buffers of the engine worker (ADR 0005 D3 preview path).
 *
 * Every preview carries a copy of the DMX output (~1 MB at 1M channels,
 * ~60 per second) transferred to the main thread. Allocating a fresh buffer
 * per preview made the main thread receive ~60 MB/s of new external memory,
 * which V8 answers with full garbage collections of its (GB-sized) heap.
 * The main thread therefore hands back the buffer of the preview before
 * the one it just received (with the ack, transferred), and the worker
 * copies the next preview into such a buffer. Buffers of another length
 * (the patch grew or shrank) are dropped; an empty pool allocates.
 */

/** Buffers kept at most (the main thread holds one, one is in flight). */
const MAX_POOLED = 3;

/** See the file header. */
export class PreviewBufferPool {
  private pool: ArrayBuffer[] = [];
  /** Previews copied into a reused buffer / a new one (tests, diagnostics). */
  readonly stats = { reused: 0, allocated: 0 };

  /** Takes a handed-back buffer (kept when the pool has room). */
  give(buffer: ArrayBuffer): void {
    if (buffer.byteLength > 0 && this.pool.length < MAX_POOLED) this.pool.push(buffer);
  }

  /** A copy of `view` in a reused buffer of its length, else in a new one. */
  copy(view: Uint8Array): Uint8Array {
    while (this.pool.length > 0) {
      const buffer = this.pool.pop()!;
      if (buffer.byteLength !== view.length) continue;
      const out = new Uint8Array(buffer);
      out.set(view);
      this.stats.reused++;
      return out;
    }
    this.stats.allocated++;
    return view.slice();
  }
}

/**
 * Preview pacing of the engine host (ADR 0005 D3).
 *
 * The engine renders (and, from P3 on, feeds its sinks) at full rate; the
 * UI gets at most one preview per display frame, coalesced to the latest
 * frame. Pacing is **ack-driven with a rate cap**:
 *
 * - A preview is posted only when the main thread acknowledged the previous
 *   one (`preview-ack`, sent after its consumers ran). A busy main thread
 *   therefore never accumulates previews: the host skips them and posts the
 *   then-latest frame once the main thread is free again (latest wins).
 * - At most one preview per `minIntervalMs` (default 10 ms, a jitter-tolerant
 *   cap above the 16 ms engine tick) even when the main thread acknowledges
 *   faster.
 * - A preview unacknowledged for `staleAfterMs` counts as lost and the next
 *   one is posted anyway, so a missing ack can never stop previews for good.
 * - The worker remembers that the newest frame was skipped while waiting
 *   (`awaitingAck`) and builds + posts it right when the ack arrives (from
 *   the engine's still-current output; nothing is copied for skipped
 *   frames), so a slow ack costs latency of at most one round trip, not a
 *   whole tick.
 *
 * Why not rAF on the main thread: rAF stops in hidden windows, but agent
 * screenshots, live collaboration and extensions read previews there too;
 * the ack works in any window state because message events are not
 * throttled like timers.
 */

/**
 * Default minimum spacing of previews: caps them at 100 Hz. The engine
 * ticks every 16 ms with timer jitter of a few ms, so a cap at exactly one
 * 60 Hz frame (16.7 ms) would skip every jittery tick; the ack keeps the
 * real rate at what the main thread consumes (≤ display rate).
 */
export const PREVIEW_MIN_INTERVAL_MS = 10;

/** Default time after which an unacknowledged preview counts as lost. */
export const PREVIEW_STALE_AFTER_MS = 1000;

/** Options of a `PreviewThrottle`. */
export interface PreviewThrottleOptions {
  minIntervalMs?: number;
  staleAfterMs?: number;
}

/** Decides per rendered frame whether a preview goes out (see file comment). */
export class PreviewThrottle {
  private readonly minIntervalMs: number;
  private readonly staleAfterMs: number;
  /** Time the last preview was posted; −∞ before the first. */
  private lastPostedAt = Number.NEGATIVE_INFINITY;
  /** True while a posted preview waits for its ack. */
  private inFlight = false;
  /** Frames skipped since the last posted preview (diagnostics). */
  private skipped = 0;

  constructor(options: PreviewThrottleOptions = {}) {
    this.minIntervalMs = options.minIntervalMs ?? PREVIEW_MIN_INTERVAL_MS;
    this.staleAfterMs = options.staleAfterMs ?? PREVIEW_STALE_AFTER_MS;
  }

  /**
   * True when a preview of the frame rendered at `nowMs` should be posted;
   * the caller then posts it and calls `posted(nowMs)`. Counts a skip
   * otherwise.
   */
  due(nowMs: number): boolean {
    const elapsed = nowMs - this.lastPostedAt;
    const ok = elapsed >= this.minIntervalMs && (!this.inFlight || elapsed >= this.staleAfterMs);
    if (!ok) this.skipped++;
    return ok;
  }

  /** Records a posted preview (now waiting for its ack). */
  posted(nowMs: number): void {
    this.lastPostedAt = nowMs;
    this.inFlight = true;
    this.skipped = 0;
  }

  /** The main thread consumed the last preview. */
  ack(): void {
    this.inFlight = false;
  }

  /**
   * True while the last preview waits for its ack (and is not yet stale):
   * the caller may keep the newest frame and post it on `ack()`.
   */
  get awaitingAck(): boolean {
    return this.inFlight;
  }

  /** Frames skipped since the last posted preview. */
  get skippedSinceLastPost(): number {
    return this.skipped;
  }

  /** Forgets all state (engine reset). */
  reset(): void {
    this.lastPostedAt = Number.NEGATIVE_INFINITY;
    this.inFlight = false;
    this.skipped = 0;
  }
}

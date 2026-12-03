// ── Engine dispatch scheduling (ADR 0005 D8) ──────────────────────────────────
//
// Packet dispatch to the engine host must not depend on
// `requestAnimationFrame`: rAF is throttled (or stopped entirely) while the
// window is hidden and blocked by long tasks, which used to delay — or, for
// the flush throttle, permanently stall — every change. Two primitives
// replace it:
//
// - `createMicrotaskCoalescer`: any number of `schedule()` calls in one task
//   run the job once, in a microtask at the end of that same task.
// - `createFlushThrottle`: leading + trailing throttle on a time window (one
//   display frame), driven by `setTimeout` and the call times themselves, so
//   a late or throttled timer never holds a flush back once the window is over.

/**
 * Coalesces `schedule()` calls of one task into a single `job()` run in a
 * microtask (same task, after the current synchronous code). A `schedule()`
 * from inside `job()` queues one more run.
 */
export function createMicrotaskCoalescer(job: () => void): { schedule: () => void } {
  let queued = false;
  const run = () => {
    queued = false;
    try { job(); }
    catch (e) { console.error('[engine] dispatch failed:', e); }
  };
  return {
    schedule() {
      if (queued) return;
      queued = true;
      queueMicrotask(run);
    },
  };
}

/** Options of `createFlushThrottle` (injectable for tests). */
export interface FlushThrottleOptions {
  /** Window in ms (default 16: one 60 Hz frame). */
  windowMs?: number;
  /** Monotonic clock in ms (default `performance.now`). */
  now?: () => number;
}

/**
 * Leading + trailing throttle: the first call runs `fn` immediately (low
 * latency); later calls inside the window are coalesced into one trailing
 * run when the window ends, so the last state always goes out. A call after
 * the window has passed runs at once even if the trailing timer is late
 * (hidden window, busy main thread).
 */
export function createFlushThrottle(fn: () => void, options: FlushThrottleOptions = {}): () => void {
  const windowMs = options.windowMs ?? 16;
  const now = options.now ?? (() => performance.now());
  let lastRun = -Infinity;
  let pending = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const run = (at: number) => {
    lastRun = at;
    pending = false;
    fn();
  };
  const onTimer = () => {
    timer = null;
    if (pending) run(now());
  };

  return () => {
    const t = now();
    if (t - lastRun >= windowMs) {
      run(t);
      return;
    }
    pending = true;
    timer ??= setTimeout(onTimer, Math.max(0, windowMs - (t - lastRun)));
  };
}

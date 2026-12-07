/**
 * In-page measurement helpers: phase timing, longest main-thread block
 * (`longtask` entries plus the wall clock of synchronous calls), sampled
 * JS heap (`performance.memory`, precise with `--enable-precise-memory-info`)
 * and an `IDBObjectStore.prototype.put` probe (count + synchronous time per
 * store: IndexedDB structured-clones the value inside `put()`).
 */

// ── Types ───────────────────────────────────────────────────────────────────

/** Result row of one phase. */
export interface PhaseRow {
  phase: string;
  /** Wall clock of the phase (ms). */
  ms: number;
  /** Longest main-thread block inside the phase (ms; longtask or own sync timing). */
  block: number;
  /** JS heap after the phase (MB), if available. */
  heapMb?: number;
  /** Free-form detail (counts, sizes, errors). */
  note?: string;
}

// ── Long tasks ──────────────────────────────────────────────────────────────

/** Every longtask entry seen so far (start, duration). */
const longTasks: Array<{ start: number; duration: number }> = [];
try {
  const observer = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) longTasks.push({ start: e.startTime, duration: e.duration });
  });
  observer.observe({ type: 'longtask', buffered: true });
}
catch (err) {
  console.warn('longtask observer unavailable', err);
}

/** Longest longtask overlapping [from, to]. */
function longestTask(from: number, to: number): number {
  let max = 0;
  for (const t of longTasks) if (t.start < to && t.start + t.duration > from) max = Math.max(max, t.duration);
  return max;
}

// ── Heartbeat ───────────────────────────────────────────────────────────────

/**
 * Longest gap between two ticks of a `MessageChannel` ping-pong while a
 * phase runs: any main-thread task (also < 50 ms, which `longtask` misses)
 * delays the next tick by its duration.
 */
let beatGap = 0;
/** Whether the heartbeat is running. */
let beating = false;
/** Time of the last tick. */
let lastBeat = 0;
const channel = new MessageChannel();
channel.port1.onmessage = () => {
  if (!beating) return;
  const now = performance.now();
  beatGap = Math.max(beatGap, now - lastBeat);
  lastBeat = now;
  channel.port2.postMessage(0);
};

/** Starts the heartbeat (resets the gap). */
function startBeat(): void {
  beatGap = 0;
  lastBeat = performance.now();
  if (!beating) {
    beating = true;
    channel.port2.postMessage(0);
  }
}

/** Stops the heartbeat and returns the longest gap, including the open one. */
function stopBeat(): number {
  beating = false;
  return Math.max(beatGap, performance.now() - lastBeat);
}

// ── Heap ────────────────────────────────────────────────────────────────────

/** Highest heap sample seen (MB). */
export let peakHeapMb = 0;

/** Current used JS heap (MB) or undefined when `performance.memory` is missing. */
export function heapMb(): number | undefined {
  const mem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
  if (!mem) return undefined;
  const mb = mem.usedJSHeapSize / 1e6;
  peakHeapMb = Math.max(peakHeapMb, mb);
  return mb;
}

// ── Phases ──────────────────────────────────────────────────────────────────

/** Resolves after `ms` (lets longtask entries arrive and the event loop breathe). */
export const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/** Recorded rows of the current run. */
export const rows: PhaseRow[] = [];

/** Longest synchronous piece measured by `syncBlock` during the current phase. */
let syncMax = 0;

/** Runs `fn` synchronously, timing it as a main-thread block of the current phase. */
export function syncBlock<T>(fn: () => T): T {
  const t = performance.now();
  try {
    return fn();
  }
  finally {
    syncMax = Math.max(syncMax, performance.now() - t);
  }
}

/**
 * Runs one phase: wall clock, longest block (max of longtasks, heartbeat
 * gaps and `syncBlock` timings), heap after. Errors are recorded, not thrown;
 * `note` may return a detail string from the result.
 */
export async function phase<T>(name: string, fn: () => T | Promise<T>, note?: (out: T) => string): Promise<T | undefined> {
  await sleep(50);
  syncMax = 0;
  const start = performance.now();
  startBeat();
  let out: T | undefined;
  let error: string | undefined;
  try {
    out = await fn();
  }
  catch (err) {
    error = `FAILED: ${String((err as Error)?.message ?? err)}`;
  }
  const gap = stopBeat();
  const end = performance.now();
  // Longtask entries are delivered asynchronously.
  await sleep(100);
  const row: PhaseRow = {
    phase: name,
    ms: end - start,
    block: Math.max(longestTask(start, end), syncMax, gap),
    heapMb: heapMb(),
    note: error ?? (note ? note(out as T) : undefined),
  };
  rows.push(row);
  console.log(`${name}: ${row.ms.toFixed(0)} ms, block ${row.block.toFixed(0)} ms${row.note ? ` (${row.note})` : ''}`);
  return out;
}

// ── IndexedDB put probe ─────────────────────────────────────────────────────

/** Per-store put counters since the last `resetPuts`. */
export const puts = new Map<string, { count: number; ms: number; maxMs: number }>();

/** Clears the put counters. */
export function resetPuts(): void {
  puts.clear();
}

/** Wraps `IDBObjectStore.prototype.put` once to count and time calls per store. */
export function installPutProbe(): void {
  const proto = IDBObjectStore.prototype as IDBObjectStore & { __probed?: boolean };
  if (proto.__probed) return;
  proto.__probed = true;
  const original = proto.put;
  proto.put = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['put']>) {
    const t = performance.now();
    try {
      return original.apply(this, args);
    }
    finally {
      const dt = performance.now() - t;
      const s = puts.get(this.name) ?? { count: 0, ms: 0, maxMs: 0 };
      s.count++;
      s.ms += dt;
      s.maxMs = Math.max(s.maxMs, dt);
      puts.set(this.name, s);
    }
  };
}

/** Short text of the put counters (`store: n puts, Σ ms, max ms`). */
export function putsNote(): string {
  return [...puts].map(([name, s]) => `${name}: ${s.count} put, Σ${s.ms.toFixed(0)} ms, max ${s.maxMs.toFixed(0)} ms`).join('; ');
}

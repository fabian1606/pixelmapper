// ── Long-task monitor (dev only, ADR 0005 D8) ─────────────────────────────────
//
// The main thread SHOULD have no task over 50 ms on an input path: a long
// task delays MIDI handling, packet dispatch and frame consumption. This
// monitor logs every offender with `console.warn('[perf] long task …')` and
// names the `trace()` measures (utils/perf.ts: packet builds, flushes, …)
// that ran inside it, which usually points at the triggering watcher/path.
//
// Source: `PerformanceObserver` with `longtask` entries where supported
// (Chromium). WebKit (WKWebView in the desktop app, Safari) has no
// `longtask`: there a cheap timer-gap probe measures how late a short
// `setTimeout` fires; a gap over the threshold means the thread was busy.

/** Tasks longer than this are logged (ms; the RAIL / Long Tasks API limit). */
export const LONG_TASK_THRESHOLD_MS = 50;
/** Interval of the timer-gap probe (ms). */
const PROBE_INTERVAL_MS = 20;
/** Max names of overlapping measures listed per warning. */
const MAX_CULPRITS = 5;

/** Options of `startLongTaskMonitor` (injectable for tests). */
export interface LongTaskMonitorOptions {
  thresholdMs?: number;
  /** Logger (default `console.warn`). */
  warn?: (message: string) => void;
  /** Force the timer-gap fallback even when `longtask` is supported. */
  forceProbe?: boolean;
}

/** Names of `performance.measure` entries overlapping [start, end] (longest first). */
export function overlappingMeasures(start: number, end: number): string[] {
  if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') return [];
  return performance.getEntriesByType('measure')
    .filter(e => e.startTime < end && e.startTime + e.duration > start && e.duration >= 1)
    .sort((a, b) => b.duration - a.duration)
    .slice(0, MAX_CULPRITS)
    .map(e => `${e.name} ${Math.round(e.duration)}ms`);
}

/** The warning line for a long task. */
function formatWarning(source: string, start: number, duration: number): string {
  const culprits = overlappingMeasures(start, start + duration);
  const inside = culprits.length > 0 ? ` — inside: ${culprits.join(', ')}` : '';
  return `[perf] long task ${Math.round(duration)} ms (${source}) at ${Math.round(start)} ms${inside}`;
}

/** True when the browser reports `longtask` entries. */
function supportsLongTask(): boolean {
  return typeof PerformanceObserver !== 'undefined'
    && (PerformanceObserver.supportedEntryTypes ?? []).includes('longtask');
}

/**
 * Starts logging long main-thread tasks. Returns a stop function. Callers
 * gate it on `import.meta.dev` (see plugins/long-task-monitor.client.ts).
 */
export function startLongTaskMonitor(options: LongTaskMonitorOptions = {}): () => void {
  const threshold = options.thresholdMs ?? LONG_TASK_THRESHOLD_MS;
  const warn = options.warn ?? ((m: string) => console.warn(m));

  if (!options.forceProbe && supportsLongTask()) {
    const observer = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (e.duration > threshold) warn(formatWarning('longtask', e.startTime, e.duration));
      }
    });
    try {
      observer.observe({ type: 'longtask', buffered: false });
      return () => observer.disconnect();
    }
    catch (e) {
      console.warn('[perf] longtask observer failed, using the timer-gap probe:', e);
    }
  }

  // Fallback: a short timer that should fire every PROBE_INTERVAL_MS; how
  // late it fires is (at least) the length of the task that blocked it.
  let expected = performance.now() + PROBE_INTERVAL_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const probe = () => {
    const now = performance.now();
    const gap = now - expected;
    // Hidden windows throttle timers (~1 s): that is not a long task.
    const hidden = typeof document !== 'undefined' && document.hidden;
    if (!hidden && gap > threshold) warn(formatWarning('timer gap', expected, gap));
    expected = now + PROBE_INTERVAL_MS;
    timer = setTimeout(probe, PROBE_INTERVAL_MS);
  };
  timer = setTimeout(probe, PROBE_INTERVAL_MS);
  return () => { if (timer !== null) clearTimeout(timer); };
}

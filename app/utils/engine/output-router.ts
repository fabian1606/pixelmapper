/**
 * `OutputRouter` (ADR 0005 D2): connects connectors' output sinks to the
 * engine host.
 *
 * - **Collect:** watches the connector set and every connector's
 *   `sinkRevision` (plus the reactive state `outputSink()` reads) and builds
 *   `{ connectorId, spec }[]`. Only a changed set reaches
 *   `setSinks` (compared by value), so revision bumps that do not change a
 *   spec cost nothing on the host.
 * - **Map events back:** `sink.error` / `sink.stats` from the host become
 *   connector `logs` / `status` / `errorMessage` (`applySinkEvent`).
 * - **Legacy split:** `running()` = connectors whose sink the host runs
 *   (`supportsSink`); they get no `sendFrame` / `onEngineState` anymore.
 *   Every other connector stays on the legacy path, fed from previews.
 * - **Hand-over:** a connector entering or leaving `running()` is told via
 *   `onSinkRunning(true | false)` (API 1.11), so it can release legacy
 *   output state that would otherwise keep a second source alive (e.g. the
 *   Art-Net bridge refreshing the last legacy frame of its routes).
 *
 * Which sinks run where: web worker = `artnet` over a WebSocket bridge and
 * `ws-frames` (`sinks/support.ts`); desktop = `artnet` in-process and
 * `serial-esp` (`app/platform/tauri/native-sinks.ts`).
 */
import { watch, type WatchStopHandle } from 'vue';
import type { Connector, OutputSinkEvent, OutputSinkSpec } from '@pixelmapper/extension-api';
import type { SinkAssignment } from './engine-host';

/** Log lines kept per connector when the router appends (mirrors `ConnectorBase`). */
const MAX_LOG_LINES = 500;

/** The same non-fatal sink error is logged at most once per this interval. */
export const SINK_ERROR_LOG_INTERVAL_MS = 5_000;

// ── Collect ───────────────────────────────────────

/**
 * Reads the output sink of every connector (pure apart from reading the
 * connectors' reactive state, which makes it trackable in a `watch`).
 * A throwing `outputSink()` counts as "no sink" (legacy path) and is
 * reported through `onError`.
 */
export function collectSinks(
  connectors: readonly Connector[],
  onError: (connector: Connector, err: unknown) => void = () => {},
): SinkAssignment[] {
  const sinks: SinkAssignment[] = [];
  for (const c of connectors) {
    // Reading the revision makes a watch re-run when the connector bumps it.
    void c.sinkRevision?.value;
    let spec: OutputSinkSpec | null = null;
    try {
      spec = c.outputSink?.() ?? null;
    }
    catch (err) {
      onError(c, err);
    }
    if (spec) sinks.push({ connectorId: c.id, spec });
  }
  return sinks;
}

/** Stable comparison key of a sink set (specs are plain JSON by contract). */
export function sinkSetKey(sinks: readonly SinkAssignment[]): string {
  return JSON.stringify(sinks);
}

// ── Event mapping ─────────────────────────────────

/** Latest statistics of one connector's sink. */
export interface SinkStats {
  fps: number;
  /** Drops reported by the latest stats event. */
  drops: number;
  /** Drops summed since the sink (re)started. */
  totalDrops: number;
  lastSendAt: number;
}

/** Per-connector bookkeeping of the event mapping. */
export interface SinkEventState {
  /** True while the connector's `error` status was set by a fatal sink error. */
  failedBySink: boolean;
  /** Last logged non-fatal message and when (log throttling). */
  lastLogged: { message: string; at: number } | null;
  stats: SinkStats | null;
}

/** Fresh bookkeeping for a connector. */
export function createSinkEventState(): SinkEventState {
  return { failedBySink: false, lastLogged: null, stats: null };
}

/** Appends a bounded log line to a connector (its `logs` array is public by contract). */
function log(connector: Connector, text: string, ts: number): void {
  connector.logs.push({ ts, text });
  if (connector.logs.length > MAX_LOG_LINES) connector.logs.splice(0, connector.logs.length - MAX_LOG_LINES);
}

/**
 * Maps one sink event onto its connector:
 * - `sink.error`, fatal → log line, `status = 'error'`, `errorMessage`;
 *   the sink stopped until a new spec arrives.
 * - `sink.error`, non-fatal → log line only (the same message at most once
 *   per `SINK_ERROR_LOG_INTERVAL_MS`; the sink keeps retrying).
 * - `sink.stats` → stored; a send after a fatal sink error (the sink
 *   recovered with a new spec) clears that error again: `status =
 *   'connected'`, `errorMessage = null`. Status the connector set itself
 *   (e.g. Art-Net node offline) is never touched.
 */
export function applySinkEvent(connector: Connector, event: OutputSinkEvent, state: SinkEventState, nowMs: number = Date.now()): void {
  if (event.type === 'sink.error') {
    if (event.fatal) {
      log(connector, `[sink] stopped: ${event.message}`, event.at);
      connector.status.value = 'error';
      connector.errorMessage.value = event.message;
      state.failedBySink = true;
      state.lastLogged = { message: event.message, at: nowMs };
      return;
    }
    const last = state.lastLogged;
    if (last && last.message === event.message && nowMs - last.at < SINK_ERROR_LOG_INTERVAL_MS) return;
    log(connector, `[sink] ${event.message}`, event.at);
    state.lastLogged = { message: event.message, at: nowMs };
    return;
  }
  const prev = state.stats;
  const recovered = state.failedBySink && event.lastSendAt > 0 && event.lastSendAt > (prev?.lastSendAt ?? 0);
  state.stats = {
    fps: event.fps,
    drops: event.drops,
    totalDrops: (prev?.totalDrops ?? 0) + event.drops,
    lastSendAt: event.lastSendAt,
  };
  if (recovered) {
    state.failedBySink = false;
    if (connector.status.value === 'error') {
      connector.status.value = 'connected';
      connector.errorMessage.value = null;
    }
    log(connector, '[sink] sending again', event.lastSendAt);
  }
}

// ── Router ────────────────────────────────────────

/** Dependencies of an `OutputRouter`. */
export interface OutputRouterOptions {
  /** The connector set (reactive, e.g. the connections store's list). */
  connectors: () => readonly Connector[];
  /** Hands the sink set to the engine host. */
  setSinks: (sinks: SinkAssignment[]) => void;
  /** True when the host executes a spec (default: none → everything legacy). */
  supportsSink?: (spec: OutputSinkSpec) => boolean;
  /** Clock (tests). */
  now?: () => number;
}

/** A running router (see file comment). */
export interface OutputRouter {
  /** Maps a sink event from the engine host onto its connector. */
  handleEvent(event: OutputSinkEvent): void;
  /** Ids of connectors whose sink the host runs (no legacy output for them). */
  running(): ReadonlySet<string>;
  /** Stops watching (the host keeps the last set). */
  stop(): void;
}

/** Starts collecting sinks and forwarding them on change. */
export function createOutputRouter(options: OutputRouterOptions): OutputRouter {
  const now = options.now ?? (() => Date.now());
  const states = new Map<string, SinkEventState>();
  /** Connectors whose `outputSink()` threw (logged once per connector). */
  const reportedErrors = new Set<string>();
  let currentKey = sinkSetKey([]);
  let running: ReadonlySet<string> = new Set();
  const supports = options.supportsSink ?? (() => false);

  const onError = (c: Connector, err: unknown) => {
    if (reportedErrors.has(c.id)) return;
    reportedErrors.add(c.id);
    console.warn(`[output-router] ${c.meta.type} outputSink() failed:`, err);
  };

  const stopWatch: WatchStopHandle = watch(
    () => collectSinks(options.connectors(), onError),
    (sinks) => {
      const key = sinkSetKey(sinks);
      if (key === currentKey) return;
      currentKey = key;
      const prevRunning = running;
      running = new Set(sinks.filter(s => supports(s.spec)).map(s => s.connectorId));
      // Forget bookkeeping of connectors that no longer have a sink.
      const ids = new Set(sinks.map(s => s.connectorId));
      for (const id of [...states.keys()]) {
        if (!ids.has(id)) states.delete(id);
      }
      options.setSinks(sinks);
      notifyHandOver(options.connectors(), prevRunning, running);
    },
    { immediate: true },
  );

  return {
    handleEvent(event) {
      const connector = options.connectors().find(c => c.id === event.connectorId);
      if (!connector) return;
      let state = states.get(event.connectorId);
      if (!state) states.set(event.connectorId, state = createSinkEventState());
      applySinkEvent(connector, event, state, now());
    },
    running: () => running,
    stop: stopWatch,
  };
}

/**
 * Tells connectors whose sink started or stopped running (`onSinkRunning`).
 * Called after `setSinks`, so a connector releasing its legacy output does
 * so once the host already has its sink. Removed connectors are not told.
 */
function notifyHandOver(connectors: readonly Connector[], prev: ReadonlySet<string>, next: ReadonlySet<string>): void {
  for (const c of connectors) {
    const was = prev.has(c.id);
    const is = next.has(c.id);
    if (was === is) continue;
    try {
      c.onSinkRunning?.(is);
    }
    catch (err) {
      console.warn(`[output-router] ${c.meta.type} onSinkRunning() failed:`, err);
    }
  }
}

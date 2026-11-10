/**
 * `SinkRuntime` — executes the connectors' output sinks in the engine
 * worker (ADR 0005 D5, phase P3).
 *
 * - **Sockets:** the connector side opens a worker-owned WebSocket per URL
 *   (`openSocket`, from a `socket.open` message with a `MessagePort`). One
 *   socket per URL; a new one replaces the old.
 * - **Drivers:** sinks are grouped by kind and URL into drivers (`artnet`
 *   per bridge URL, `ws-frames` per node URL). A driver sees the socket of
 *   its URL and encodes + sends one message per rendered frame (`frame`),
 *   synchronously inside the worker tick. Nothing waits: no socket, not
 *   ready or backpressure = the frame is dropped and counted.
 * - **Status:** `sink.stats` per connector about once per second, and
 *   `sink.error` from the drivers, via `emit` (posted to the host, which
 *   maps them onto the connectors, `OutputRouter.handleEvent`).
 *
 * Kinds the worker cannot run (`serial-esp`, Art-Net over the in-process
 * bridge) are ignored here; `workerSupportsSink` tells the host so those
 * connectors stay on the legacy path.
 */
import type { OutputSinkEvent } from '@pixelmapper/extension-api';
import type { SinkAssignment } from '../engine-host';
import { RelaySocket, type RelayPort, type WebSocketCtor } from './relay-socket';
import { workerSupportsSink, sinkSocketUrl } from './support';
import { ArtNetDriver } from './artnet-driver';
import { WsFramesDriver } from './ws-frames-driver';

/** Interval of `sink.stats` events. */
export const STATS_INTERVAL_MS = 1000;

/** What a driver may report (per connector). */
export interface SinkDriverContext {
  /** One frame went out for the connector at `now`. */
  sent(connectorId: string, now: number): void;
  /** One frame could not go out (not connected, backpressure). */
  dropped(connectorId: string): void;
  /** Reports an error (`fatal` = the sink stopped until a new spec). */
  error(connectorId: string, message: string, fatal: boolean): void;
}

/** Executes the sinks of one kind and URL. */
export interface SinkDriver {
  /** The sinks of this driver (same kind and URL); never empty. */
  setSinks(sinks: readonly SinkAssignment[]): void;
  /** The socket of the URL changed (attached, opened, ready, closed) or is null. */
  setSocket(socket: RelaySocket | null): void;
  /** Encodes and sends one rendered frame (final DMX of all universes; a view, copy what you keep). */
  frame(dmx: Uint8Array, now: number): void;
  /** Stops (sinks removed); releases interceptors. */
  dispose(): void;
}

/** Per-connector statistics of the current interval. */
interface StatsWindow {
  frames: number;
  drops: number;
  lastSendAt: number;
}

/** Options of a runtime. */
export interface SinkRuntimeOptions {
  /** Posts a status event to the host. */
  emit(event: OutputSinkEvent): void;
  /** WebSocket implementation (tests). */
  WebSocketImpl?: WebSocketCtor;
}

export class SinkRuntime {
  private sinks: SinkAssignment[] = [];
  private readonly sockets = new Map<string, RelaySocket>();
  private readonly drivers = new Map<string, SinkDriver>();
  private readonly stats = new Map<string, StatsWindow>();
  private statsAt = 0;
  private readonly context: SinkDriverContext;

  constructor(private readonly options: SinkRuntimeOptions) {
    this.context = {
      sent: (id, now) => {
        const w = this.window(id);
        w.frames++;
        w.lastSendAt = now;
      },
      dropped: (id) => { this.window(id).drops++; },
      error: (connectorId, message, fatal) => {
        this.options.emit({ type: 'sink.error', connectorId, message, fatal, at: Date.now() });
      },
    };
  }

  // ── Sinks ────────────────────────────────────

  /** Replaces the sink set (from `EngineHost.setSinks`, also replayed after a respawn). */
  setSinks(sinks: readonly SinkAssignment[]): void {
    this.sinks = sinks.filter(s => workerSupportsSink(s.spec));
    const groups = new Map<string, SinkAssignment[]>();
    for (const s of this.sinks) {
      const key = driverKey(s);
      let list = groups.get(key);
      if (!list) groups.set(key, list = []);
      list.push(s);
    }
    // Drop drivers without sinks, update or create the others.
    for (const [key, driver] of this.drivers) {
      if (!groups.has(key)) {
        driver.dispose();
        this.drivers.delete(key);
      }
    }
    for (const [key, list] of groups) {
      let driver = this.drivers.get(key);
      if (!driver) {
        driver = this.createDriver(list[0]!);
        this.drivers.set(key, driver);
        driver.setSinks(list);
        driver.setSocket(this.liveSocket(sinkSocketUrl(list[0]!.spec)));
      }
      else {
        driver.setSinks(list);
      }
    }
    // Forget statistics of connectors without a sink.
    const ids = new Set(this.sinks.map(s => s.connectorId));
    for (const id of [...this.stats.keys()]) if (!ids.has(id)) this.stats.delete(id);
  }

  // ── Sockets ──────────────────────────────────

  /** Opens the worker-owned socket of `url` for a connector's relay port. */
  openSocket(url: string, port: RelayPort): void {
    this.sockets.get(url)?.close(1000, 'replaced by a new connection');
    const socket = new RelaySocket(url, port, { onStateChange: s => this.onSocketState(s) }, this.options.WebSocketImpl);
    if (!socket.closed) this.sockets.set(url, socket);
    this.notifyDrivers(url);
  }

  /** Socket state changed → drivers of its URL. */
  private onSocketState(socket: RelaySocket): void {
    if (socket.closed && this.sockets.get(socket.url) === socket) this.sockets.delete(socket.url);
    this.notifyDrivers(socket.url);
  }

  /** The current (not closed) socket of a URL. */
  private liveSocket(url: string): RelaySocket | null {
    const s = this.sockets.get(url);
    return s && !s.closed ? s : null;
  }

  private notifyDrivers(url: string): void {
    const socket = this.liveSocket(url);
    for (const [key, driver] of this.drivers) {
      if (key.endsWith(`|${url}`)) driver.setSocket(socket);
    }
  }

  // ── Frames ───────────────────────────────────

  /** Runs every sink for one rendered frame, then emits due statistics. */
  frame(dmx: Uint8Array, now: number): void {
    for (const driver of this.drivers.values()) {
      try {
        driver.frame(dmx, now);
      }
      catch (e) {
        console.error('[sinks] driver failed:', e);
      }
    }
    this.flushStats(now);
  }

  /** Emits `sink.stats` per connector once per `STATS_INTERVAL_MS`. */
  flushStats(now: number): void {
    if (this.statsAt === 0) this.statsAt = now;
    const span = now - this.statsAt;
    if (span < STATS_INTERVAL_MS) return;
    this.statsAt = now;
    for (const s of this.sinks) {
      const w = this.window(s.connectorId);
      this.options.emit({
        type: 'sink.stats',
        connectorId: s.connectorId,
        fps: Math.round((w.frames * 1000) / span),
        drops: w.drops,
        lastSendAt: w.lastSendAt,
      });
      w.frames = 0;
      w.drops = 0;
    }
  }

  /** Closes every socket and stops all drivers (tests, worker shutdown). */
  dispose(): void {
    for (const d of this.drivers.values()) d.dispose();
    this.drivers.clear();
    for (const s of this.sockets.values()) s.close(1001, 'engine stopped');
    this.sockets.clear();
  }

  // ── Internals ────────────────────────────────

  private window(id: string): StatsWindow {
    let w = this.stats.get(id);
    if (!w) this.stats.set(id, w = { frames: 0, drops: 0, lastSendAt: 0 });
    return w;
  }

  private createDriver(first: SinkAssignment): SinkDriver {
    switch (first.spec.kind) {
      case 'artnet': return new ArtNetDriver(this.context);
      case 'ws-frames': return new WsFramesDriver(this.context);
      default: throw new Error(`no worker driver for sink kind ${first.spec.kind}`);
    }
  }
}

/** Driver key: kind + socket URL (one bridge or one strip node per socket). */
function driverKey(s: SinkAssignment): string {
  return `${s.spec.kind}|${sinkSocketUrl(s.spec)}`;
}

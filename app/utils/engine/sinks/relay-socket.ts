/**
 * `RelaySocket` — a WebSocket owned by the engine worker (ADR 0005 D5).
 *
 * The connector on the main thread drives it over a `MessagePort`
 * (`relay-protocol.ts`): its control messages go out unchanged, everything
 * the peer sends goes back (minus what a sink driver intercepts, e.g. the
 * results of the worker's own `dmxRoutes` commands). Sink drivers send
 * their per-frame data into the same socket while the connector marked it
 * `ready`, so the peer sees one client and one ordered stream.
 *
 * Sends never block: `sendFrame` refuses while more than
 * `max(MAX_BUFFERED_BYTES, frame size)` wait in the socket (the frame is
 * dropped; the next one carries the newer state anyway). Scaling the limit
 * with the frame keeps "at most about one older frame queued" for frame
 * sets larger than the fixed limit (1,960 universes ≈ 1 MB), which a fixed
 * 256 KiB would refuse whenever the previous frame had not fully drained.
 */
import { RELAY_ABNORMAL_CLOSE, type RelayCommand, type RelayEvent } from './relay-protocol';

/** Frames are dropped while more than this waits in the socket (as `WsBridgeBackend`). */
export const MAX_BUFFERED_BYTES = 256 * 1024;

/** WebSocket readyState OPEN. */
const WS_OPEN = 1;

/** Constructor of a WebSocket (injectable for tests). */
export type WebSocketCtor = new (url: string) => WebSocket;

/** Minimal port surface (a `MessagePort`; tests use a fake). */
export interface RelayPort {
  onmessage: ((e: MessageEvent) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
  close(): void;
}

/** Result of a frame send. */
export type FrameSendResult = 'sent' | 'busy' | 'down';

/** Hooks of the runtime that owns the socket. */
export interface RelaySocketHooks {
  /** Open / ready / closed changed. */
  onStateChange(socket: RelaySocket): void;
}

export class RelaySocket {
  /** True between the WebSocket's `open` and its close. */
  open = false;
  /** Set by the connector: sink frames may flow. */
  ready = false;
  /** True once closed by either side (final). */
  closed = false;
  /**
   * Text interceptors of sink drivers: return true to consume a message
   * (it is not relayed to the connector).
   */
  readonly interceptors = new Set<(text: string) => boolean>();

  private readonly ws: WebSocket;

  constructor(
    readonly url: string,
    private readonly port: RelayPort,
    private readonly hooks: RelaySocketHooks,
    WebSocketImpl: WebSocketCtor = globalThis.WebSocket as WebSocketCtor,
  ) {
    this.port.onmessage = e => this.onCommand(e.data as RelayCommand);
    let ws: WebSocket;
    try {
      ws = new WebSocketImpl(url);
    }
    catch (e) {
      // Invalid URL etc.: report asynchronously like a failed connect.
      this.ws = null as unknown as WebSocket;
      queueMicrotask(() => this.finish(RELAY_ABNORMAL_CLOSE, (e as Error)?.message ?? String(e), true));
      return;
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.addEventListener('open', () => {
      if (this.closed) return;
      this.open = true;
      this.post({ op: 'open' });
      this.hooks.onStateChange(this);
    });
    ws.addEventListener('message', (ev: MessageEvent) => this.onPeerMessage(ev.data));
    ws.addEventListener('close', (ev: CloseEvent) => this.finish(ev?.code ?? RELAY_ABNORMAL_CLOSE, ev?.reason ?? '', true));
    ws.addEventListener('error', () => { /* `close` follows */ });
  }

  /** Bytes waiting in the socket. */
  get bufferedAmount(): number {
    return this.ws?.bufferedAmount ?? 0;
  }

  /**
   * Sends one sink frame when ready and not backpressured: refused while
   * more than `max(MAX_BUFFERED_BYTES, data.byteLength)` bytes wait, i.e.
   * while more than about one older frame is still queued.
   */
  sendFrame(data: Uint8Array): FrameSendResult {
    if (!this.canSend() || !this.ready) return 'down';
    if (this.ws.bufferedAmount > Math.max(MAX_BUFFERED_BYTES, data.byteLength)) return 'busy';
    try {
      this.ws.send(data);
      return 'sent';
    }
    catch {
      return 'down';
    }
  }

  /** Sends a text message of a sink driver (e.g. `dmxRoutes`); false when not possible. */
  sendText(text: string): boolean {
    if (!this.canSend()) return false;
    try {
      this.ws.send(text);
      return true;
    }
    catch {
      return false;
    }
  }

  /** Closes from the worker side (sinks removed, runtime disposed, replaced). */
  close(code = 1000, reason = ''): void {
    this.finish(code, reason, true);
  }

  // ── Internals ────────────────────────────────

  private canSend(): boolean {
    return !this.closed && this.open && this.ws.readyState === WS_OPEN;
  }

  /** A command of the connector. */
  private onCommand(m: RelayCommand): void {
    if (this.closed || !m) return;
    switch (m.op) {
      case 'send':
        if (!this.canSend()) return;
        try { this.ws.send(m.data); }
        catch { /* `close` follows */ }
        break;
      case 'ready':
        if (this.ready === m.ready) return;
        this.ready = m.ready;
        this.hooks.onStateChange(this);
        break;
      case 'close':
        this.finish(1000, '', false);
        break;
    }
  }

  /** A message of the peer → interceptors, else the connector. */
  private onPeerMessage(data: unknown): void {
    if (this.closed) return;
    if (typeof data === 'string') {
      for (const intercept of this.interceptors) {
        try {
          if (intercept(data)) return;
        }
        catch (e) {
          console.warn('[sinks] interceptor failed:', e);
        }
      }
      this.post({ op: 'message', data });
      return;
    }
    if (data instanceof ArrayBuffer) this.post({ op: 'message', data }, [data]);
  }

  /** Ends the socket once; `notify` reports the close to the connector. */
  private finish(code: number, reason: string, notify: boolean): void {
    if (this.closed) return;
    this.closed = true;
    this.open = false;
    this.ready = false;
    try { this.ws?.close(); }
    catch { /* already closed */ }
    if (notify) this.post({ op: 'close', code, reason });
    this.port.onmessage = null;
    // The main side closes its end when it gets the `close` event; closing
    // here right after posting could lose that event.
    if (!notify) {
      try { this.port.close(); }
      catch { /* already closed */ }
    }
    this.hooks.onStateChange(this);
  }

  private post(event: RelayEvent, transfer: Transferable[] = []): void {
    try { this.port.postMessage(event, transfer); }
    catch { /* port gone */ }
  }
}

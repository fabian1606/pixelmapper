/**
 * Main-thread side of the sink socket relays (ADR 0005 D5, API 1.10
 * `sinkSockets`): a connector's `SinkSocket` backed by one end of a
 * `MessageChannel`; the other end goes to the engine worker, which owns the
 * actual WebSocket (`sinks/relay-socket.ts`).
 *
 * A terminated worker sends nothing (MessagePorts have no close event), so
 * the host calls `closeAll` on a respawn: every open socket reports
 * `onClose(1006)` and its connector reconnects — to the new worker.
 */
import type { SinkSocket, SinkSocketHandlers } from '@pixelmapper/extension-api';
import { RELAY_ABNORMAL_CLOSE, type RelayCommand, type RelayEvent } from './sinks/relay-protocol';

/** Hands the worker's end of a new relay to the worker (`socket.open`). */
export type RelayPortSender = (url: string, port: MessagePort) => void;

/** One relay's control side. */
class RelayedSocket implements SinkSocket {
  isOpen = false;
  private closed = false;

  constructor(
    private readonly port: MessagePort,
    private readonly handlers: SinkSocketHandlers,
    private readonly onFinished: (s: RelayedSocket) => void,
  ) {
    port.onmessage = e => this.onEvent(e.data as RelayEvent);
  }

  send(data: string | Uint8Array): void {
    if (this.closed) throw new Error('sink socket is closed');
    if (typeof data === 'string') return this.post({ op: 'send', data });
    const copy = data.slice();
    this.post({ op: 'send', data: copy.buffer }, [copy.buffer]);
  }

  setReady(ready: boolean): void {
    if (!this.closed) this.post({ op: 'ready', ready });
  }

  close(): void {
    if (this.closed) return;
    this.post({ op: 'close' });
    this.finish();
  }

  /** Ends the relay from the host side and reports `code` (respawn). */
  abort(code: number, reason: string): void {
    if (this.closed) return;
    this.finish();
    // Handlers run asynchronously, as for a real close.
    queueMicrotask(() => this.handlers.onClose(code, reason));
  }

  private onEvent(m: RelayEvent): void {
    if (this.closed || !m) return;
    switch (m.op) {
      case 'open':
        this.isOpen = true;
        this.handlers.onOpen();
        break;
      case 'message':
        this.handlers.onMessage(typeof m.data === 'string' ? m.data : new Uint8Array(m.data));
        break;
      case 'close':
        this.finish();
        this.handlers.onClose(m.code, m.reason);
        break;
    }
  }

  private finish(): void {
    this.closed = true;
    this.isOpen = false;
    this.port.onmessage = null;
    try { this.port.close(); }
    catch { /* already closed */ }
    this.onFinished(this);
  }

  private post(m: RelayCommand, transfer: Transferable[] = []): void {
    this.port.postMessage(m, transfer);
  }
}

/** The open relays of one engine host. */
export class SinkSocketRelays {
  private readonly open = new Set<RelayedSocket>();

  constructor(private readonly sendPort: RelayPortSender) {}

  /** Opens a worker-owned socket to `url` (see `SinkSocketApi.open`). */
  openSocket(url: string, handlers: SinkSocketHandlers): SinkSocket {
    const channel = new MessageChannel();
    const socket = new RelayedSocket(channel.port1, handlers, s => this.open.delete(s));
    this.open.add(socket);
    this.sendPort(url, channel.port2);
    return socket;
  }

  /** Reports every open socket as closed (the worker that owned them is gone). */
  closeAll(code = RELAY_ABNORMAL_CLOSE, reason = 'engine restarted'): void {
    for (const s of [...this.open]) s.abort(code, reason);
  }

  /** Number of open relays (tests, diagnostics). */
  get size(): number {
    return this.open.size;
  }
}

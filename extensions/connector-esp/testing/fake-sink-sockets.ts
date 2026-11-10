/**
 * Fake host-owned sockets (`sinkSockets`, API 1.10) for the strip node
 * tests: an opener that records every socket and lets the test play the
 * engine host's side (open, node messages, close). Not used at runtime.
 */
import type { SinkSocket, SinkSocketHandlers } from '@pixelmapper/extension-api';
import type { SinkSocketOpener } from '../node-socket';

/** One fake host-owned socket (the connector's `SinkSocket` plus host-side controls). */
export class FakeSinkSocket implements SinkSocket {
  isOpen = false;
  /** Set by `close()` from the connector. */
  closed = false;
  /** Every control message the connector sent, in order. */
  readonly sent: Array<string | Uint8Array> = [];
  /** Every `setReady` call, in order. */
  readonly readyCalls: boolean[] = [];

  constructor(readonly url: string, private readonly handlers: SinkSocketHandlers) {}

  // ── Connector side ───────────────────────────

  send(data: string | Uint8Array): void {
    if (this.closed || !this.isOpen) throw new Error('sink socket is closed');
    this.sent.push(typeof data === 'string' ? data : data.slice());
  }

  setReady(ready: boolean): void {
    this.readyCalls.push(ready);
  }

  close(): void {
    this.closed = true;
    this.isOpen = false;
  }

  // ── Host side ────────────────────────────────

  /** The worker's WebSocket opened. */
  open(): void {
    this.isOpen = true;
    this.handlers.onOpen();
  }

  /** A message of the node. */
  message(data: string | Uint8Array): void {
    this.handlers.onMessage(data);
  }

  /** The worker's WebSocket closed (or never opened). */
  drop(code = 1006, reason = ''): void {
    this.isOpen = false;
    this.handlers.onClose(code, reason);
  }
}

/** Opener recording its sockets; `sockets.at(-1)` is the current one. */
export function fakeSinkSockets(): { open: SinkSocketOpener; sockets: FakeSinkSocket[] } {
  const sockets: FakeSinkSocket[] = [];
  return {
    sockets,
    open: (url, handlers) => {
      const s = new FakeSinkSocket(url, handlers);
      sockets.push(s);
      return s;
    },
  };
}

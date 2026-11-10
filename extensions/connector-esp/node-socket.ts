/**
 * `NodeSocket` — the connection of a WebSocket strip node, in one of two
 * modes behind the same surface (ADR 0005 D5):
 *
 * - **relayed**: the engine host owns the WebSocket (`sinkSockets.open`,
 *   API 1.10; web: the engine worker). The connector only sends control
 *   packets (version request) through it and marks it ready; the host
 *   sends the pixel frames of the connector's `ws-frames` sink itself.
 * - **direct**: the host owns no sockets (`sinkSockets.open` → null:
 *   native desktop engine host, tests without host). The connector opens its own
 *   WebSocket and sends the frames from `onEngineState` (legacy path).
 *
 * Handlers run asynchronously and never after `close()`.
 */
import { sinkSockets, type SinkSocket, type SinkSocketHandlers } from '@pixelmapper/extension-api';

/** Opens a host-owned socket (`sinkSockets.open`; injectable for tests). */
export type SinkSocketOpener = (url: string, handlers: SinkSocketHandlers) => SinkSocket | null;

/** Default opener: the host's `sinkSockets` service. */
export const hostSinkSocketOpener: SinkSocketOpener = (url, handlers) => sinkSockets.open(url, handlers);

/** Events of a node socket. */
export interface NodeSocketHandlers {
  /** The socket is open; `send` may be used. */
  onOpen(): void;
  /** A text message of the node (log lines, `[version] x.y.z`). Binary messages are ignored. */
  onText(text: string): void;
  /** The socket failed (direct mode only; the socket is unusable afterwards). */
  onError(): void;
  /** The socket closed (also when it never opened). */
  onClose(): void;
}

/** Connection to one strip node. */
export interface NodeSocket {
  /** True when the engine host owns the socket and sends the frames. */
  readonly relayed: boolean;
  /** True while packets can be sent. */
  readonly isOpen: boolean;
  /** Sends one packet. May throw when the socket is gone. */
  send(packet: Uint8Array): void;
  /** Lets the host's sink frames flow (relayed mode; no-op in direct mode). */
  setReady(ready: boolean): void;
  /** Closes the socket. Idempotent; no handler runs afterwards. */
  close(): void;
}

/** WebSocket readyState OPEN (the constant, so test fakes need not define it). */
const WS_OPEN = 1;

// ── Factory ─────────────────────────────────────────

/**
 * Opens a node socket: relayed through the host when `open` returns a
 * socket, else a direct WebSocket. Throws like `new WebSocket` for an
 * invalid URL in direct mode.
 */
export function openNodeSocket(url: string, handlers: NodeSocketHandlers, open: SinkSocketOpener = hostSinkSocketOpener): NodeSocket {
  return openRelayed(url, handlers, open) ?? openDirect(url, handlers);
}

// ── Relayed (host-owned) ────────────────────────────

/** Relayed node socket, or null when the host owns no sockets. */
function openRelayed(url: string, handlers: NodeSocketHandlers, open: SinkSocketOpener): NodeSocket | null {
  // Guards against handlers after `close()` (the relay promises it, this keeps it local).
  let closed = false;
  const socket = open(url, {
    onOpen: () => { if (!closed) handlers.onOpen(); },
    onMessage: (data) => { if (!closed && typeof data === 'string') handlers.onText(data); },
    onClose: () => {
      if (closed) return;
      closed = true;
      handlers.onClose();
    },
  });
  if (!socket) return null;
  return {
    relayed: true,
    get isOpen() {
      return !closed && socket.isOpen;
    },
    send: packet => socket.send(packet),
    setReady: (ready) => { if (!closed) socket.setReady(ready); },
    close: () => {
      if (closed) return;
      closed = true;
      socket.close();
    },
  };
}

// ── Direct (own WebSocket) ──────────────────────────

/** Direct WebSocket node socket (legacy path). */
function openDirect(url: string, handlers: NodeSocketHandlers): NodeSocket {
  const ws = new WebSocket(url);
  ws.binaryType = 'arraybuffer';
  let closed = false;
  /** Ends the socket once; the listeners stay attached but are muted by `closed`. */
  const finish = () => {
    closed = true;
    try { ws.close(); }
    catch { /* already closed */ }
  };
  ws.addEventListener('open', () => { if (!closed) handlers.onOpen(); });
  ws.addEventListener('message', (ev: MessageEvent) => {
    if (!closed && typeof ev.data === 'string') handlers.onText(ev.data);
  });
  ws.addEventListener('close', () => {
    if (closed) return;
    finish();
    handlers.onClose();
  });
  ws.addEventListener('error', () => {
    if (closed) return;
    // The `close` that follows an error is muted: one failure, one retry.
    finish();
    handlers.onError();
  });
  return {
    relayed: false,
    get isOpen() {
      return !closed && ws.readyState === WS_OPEN;
    },
    send: packet => ws.send(packet),
    setReady: () => { /* frames come from the connector itself */ },
    close: () => { if (!closed) finish(); },
  };
}

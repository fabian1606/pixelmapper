/**
 * `BridgeTransport` through a socket owned by the engine host (ADR 0005
 * D5, extension API 1.10 `sinkSockets`): in the browser the engine worker
 * holds the WebSocket to `pmnet-bridge serve` and sends the DMX frame sets
 * itself, every rendered frame, without the UI thread. This transport
 * relays the backend's control traffic (handshake, commands, events) over
 * a `MessagePort` into that same socket, so the bridge sees ONE client and
 * the order `dmxRoutes` → frame sets stays the order of one socket.
 *
 * - `ownsDmx`: the engine host owns the connection's route table and frame
 *   sets; `WsBridgeBackend.sendDmx` is a no-op on this transport.
 * - `markReady()`: called by the backend once the `hello` handshake is
 *   done; only then does the host start sending frame sets.
 * - `bufferedAmount` is 0: control messages are small, frame-set
 *   backpressure is handled in the worker.
 *
 * When the host owns no sockets (`sinkSockets.open` → null: tests, older
 * hosts) each attempt falls back to `fallback` (a plain WebSocket), and DMX
 * takes the legacy path through the backend. The desktop app never uses
 * this transport (in-process bridge, `in-process-transport.ts`).
 */
import { sinkSockets, type SinkSocket, type SinkSocketHandlers } from '@pixelmapper/extension-api';
import type { BridgeTransportFactory } from './bridge-transport';
import { createWebSocketTransport } from './websocket-transport';

/** Opens a host-owned socket (`sinkSockets.open`; injectable for tests). */
export type SinkSocketOpener = (url: string, handlers: SinkSocketHandlers) => SinkSocket | null;

/** Factory of relayed transports, falling back to `fallback` when the host owns no sockets. */
export function createWorkerRelayTransport(
  open: SinkSocketOpener = (url, handlers) => sinkSockets.open(url, handlers),
  fallback: BridgeTransportFactory = createWebSocketTransport(),
): BridgeTransportFactory {
  return (url, handlers) => {
    const socket = open(url, {
      onOpen: () => handlers.onOpen(),
      // The bridge sends no binary messages (protocol 1.0).
      onMessage: (data) => { if (typeof data === 'string') handlers.onMessage(data); },
      onClose: (code, reason) => handlers.onClose(code, reason),
    });
    if (!socket) return fallback(url, handlers);
    return {
      get isOpen() {
        return socket.isOpen;
      },
      bufferedAmount: 0,
      ownsDmx: true,
      sendText: text => socket.send(text),
      sendBinary: data => socket.send(data),
      markReady: () => socket.setReady(true),
      close: () => socket.close(),
    };
  };
}

/**
 * Messages of a sink socket relay (ADR 0005 D5): the `MessagePort` between
 * the main-thread control side (`SinkSocket`, `sink-socket-relay.ts`) and
 * the worker-owned WebSocket (`RelaySocket`, `relay-socket.ts`).
 *
 * The host transfers the worker's end with `{ type: 'socket.open', url,
 * port }` on the worker's own channel; afterwards both sides only talk over
 * the port. Binary data travels as transferred `ArrayBuffer`s.
 */

/** Main thread → worker. */
export type RelayCommand =
  /** One control message for the peer (text or bytes). */
  | { op: 'send'; data: string | ArrayBuffer }
  /** Sink frames may (not) flow into the socket. */
  | { op: 'ready'; ready: boolean }
  /** Close the socket (no `close` event is sent back). */
  | { op: 'close' };

/** Worker → main thread. */
export type RelayEvent =
  | { op: 'open' }
  | { op: 'message'; data: string | ArrayBuffer }
  | { op: 'close'; code: number; reason: string };

/** Close code reported when a socket ended without one (as WebSocket's abnormal closure). */
export const RELAY_ABNORMAL_CLOSE = 1006;

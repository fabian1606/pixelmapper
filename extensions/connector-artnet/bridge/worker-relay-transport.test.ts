/**
 * Worker relay transport (ADR 0005 D5): `WsBridgeBackend` over a socket
 * owned by the engine host — control traffic goes through, the socket is
 * marked ready after the handshake, the backend sends no DMX itself, and
 * without host sockets the plain WebSocket fallback is used.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { SinkSocket, SinkSocketHandlers } from '@pixelmapper/extension-api';
import { WsBridgeBackend, type WebSocketFactory } from './ws-bridge-backend';
import { createWebSocketTransport } from './websocket-transport';
import { createWorkerRelayTransport, type SinkSocketOpener } from './worker-relay-transport';
import { FakeBridgeSocket } from './testing/fake-socket';

/** Lets queued microtasks and timers of 0 ms run. */
const tick = () => new Promise<void>(r => setTimeout(r, 0));

/**
 * Opener that "relays" onto a `FakeBridgeSocket` (standing in for the
 * worker's WebSocket) and records `setReady`.
 */
function fakeOpener() {
  const ready: boolean[] = [];
  const opener: SinkSocketOpener = (url, handlers: SinkSocketHandlers) => {
    const ws = new FakeBridgeSocket(url);
    ws.addEventListener('open', () => handlers.onOpen());
    ws.addEventListener('message', ev => handlers.onMessage((ev as MessageEvent).data as string));
    ws.addEventListener('close', ev => handlers.onClose((ev as CloseEvent).code ?? 1006, ''));
    const socket: SinkSocket = {
      get isOpen() { return ws.readyState === 1; },
      send: data => ws.send(data),
      setReady: r => { ready.push(r); },
      close: () => ws.close(),
    };
    return socket;
  };
  return { opener, ready };
}

const fallback = createWebSocketTransport(FakeBridgeSocket as unknown as WebSocketFactory);

beforeEach(() => {
  FakeBridgeSocket.instances = [];
});

describe('createWorkerRelayTransport', () => {
  it('handshakes through the relay, marks it ready and leaves the DMX to the engine host', async () => {
    const { opener, ready } = fakeOpener();
    const b = new WsBridgeBackend({ url: () => 'ws://127.0.0.1:7777', clientVersion: '9.9.9', transport: createWorkerRelayTransport(opener, fallback) });
    b.start();
    const s = FakeBridgeSocket.last;
    s.handshake();
    await tick();
    expect(b.state.value.kind).toBe('connected');
    expect(ready).toEqual([true]);

    // Commands still work through the relay.
    const pending = b.request('nodes', {});
    expect(s.command('nodes')).toBeDefined();
    s.answer('nodes', { nodes: [] });
    await expect(pending).resolves.toEqual({ nodes: [] });

    // No routes and no frame sets from the main thread.
    b.sendDmx({ nodeId: 'N1', portAddress: 0 }, new Uint8Array(512));
    await tick();
    expect(s.command('dmxRoutes')).toBeUndefined();
    expect(s.frameSets()).toHaveLength(0);
    b.stop();
  });

  it('falls back to a plain WebSocket (legacy DMX) when the host owns no sockets', async () => {
    const b = new WsBridgeBackend({ url: () => 'ws://127.0.0.1:7777', clientVersion: '9.9.9', transport: createWorkerRelayTransport(() => null, fallback) });
    b.start();
    const s = FakeBridgeSocket.last;
    s.handshake();
    await tick();
    b.sendDmx({ nodeId: 'N1', portAddress: 0 }, new Uint8Array(512));
    await tick();
    expect(s.command('dmxRoutes')).toBeDefined();
    expect(s.frameSets()).toHaveLength(1);
    b.stop();
  });
});

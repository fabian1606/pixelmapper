/**
 * WebSocket strip node connection modes (ADR 0005 D5): relayed through a
 * socket the engine host owns (control traffic only, the host sends the
 * frames) and the direct fallback with the connector's own WebSocket.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { Json } from '@pixelmapper/extension-api';
import { installSharedGlobals } from '~/utils/extensions/shared-globals';
import { registerExtension, resetRegistry } from '~/utils/extensions/registry';
import { createKindFixture, getKind } from '~/utils/kinds/kind-host';
import { useEngineStore } from '~/stores/engine-store';
import strips from '../neopixel-strip/extension';
import { TYPE_PIXEL_FRAME, TYPE_STRIP_SLOTS, versionRequest } from './protocol';
import { WsStripConnector } from './ws-strip-connector';
import { hostSinkSocketOpener, openNodeSocket } from './node-socket';
import { fakeSinkSockets } from './testing/fake-sink-sockets';

// ── Fakes ───────────────────────────────────────────

/** Direct-mode WebSockets, in construction order. */
const directSockets: FakeWebSocket[] = [];

/** WebSocket the test opens, messages and closes by hand. */
class FakeWebSocket {
  static OPEN = 1;
  readyState = 0;
  binaryType = '';
  readonly sent: Uint8Array[] = [];
  closed = false;
  private handlers: Record<string, (ev?: unknown) => void> = {};
  constructor(public url: string) { directSockets.push(this); }
  addEventListener(type: string, cb: (ev?: unknown) => void) { this.handlers[type] = cb; }
  send(p: Uint8Array) { this.sent.push(p); }
  close() { this.closed = true; this.readyState = 3; }
  /** Plays the peer: `open`, `message`, `error`, `close`. */
  emit(type: string, ev?: unknown) {
    if (type === 'open') this.readyState = 1;
    this.handlers[type]?.(ev);
  }
}

beforeAll(() => {
  vi.stubGlobal('Worker', class { postMessage() {} terminate() {} onmessage = null; onerror = null; });
  vi.stubGlobal('WebSocket', FakeWebSocket);
});

beforeEach(() => {
  setActivePinia(createPinia());
  resetRegistry();
  installSharedGlobals();
  registerExtension(strips);
  directSockets.length = 0;
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

/** A 4-LED RGB strip at address 11 (DMX 10–21). */
function addStrip() {
  const f = createKindFixture(getKind('neopixel-strip')!.def, { id: 'strip-1', config: { shapeType: 'line', ledCount: 4, ledsPerMeter: 4, groupSize: 1, chipType: 'WS2812B', clockwise: true, points: [] } as Json });
  f.startAddress = 11;
  useEngineStore().sceneNodes.push(f);
  return f;
}

const CONFIG = { url: 'ws://node/ws', fixtureSlots: [{ fixtureId: 'strip-1', pin: 7 }] };

// ── Relayed ─────────────────────────────────────────

describe('WebSocket strip node, relayed through the engine host', () => {
  it('sends the version request through the relay, then marks it ready', async () => {
    addStrip();
    const relay = fakeSinkSockets();
    const c = WsStripConnector.fromConfig('n', CONFIG, relay.open);
    await c.connect();
    expect(directSockets).toHaveLength(0);
    const s = relay.sockets[0]!;
    expect(s.url).toBe('ws://node/ws');
    expect(c.status.value).toBe('connecting');
    expect(s.readyCalls).toEqual([]);

    s.open();
    expect(c.status.value).toBe('connected');
    expect(c.relayed).toBe(true);
    expect(s.sent).toEqual([versionRequest()]);
    expect(s.readyCalls).toEqual([true]);
    await c.disconnect();
  });

  it('parses version and pin from the node\'s log lines', async () => {
    addStrip();
    const relay = fakeSinkSockets();
    const c = WsStripConnector.fromConfig('n', CONFIG, relay.open);
    await c.connect();
    const s = relay.sockets[0]!;
    s.open();
    s.message('[boot] strip node pin=13\n[version] 1.4.2\n');
    // Binary messages are not log lines.
    s.message(Uint8Array.from([1, 2, 3]));
    expect(c.firmwareVersion.value).toBe('1.4.2');
    expect(c.devicePin.value).toBe(13);
    expect(c.logs.some(l => l.text.includes('[boot] strip node pin=13'))).toBe(true);
    await c.disconnect();
  });

  it('describes its sink only while connected, and sends no frames itself', async () => {
    addStrip();
    const relay = fakeSinkSockets();
    const c = WsStripConnector.fromConfig('n', CONFIG, relay.open);
    expect(c.outputSink()).toBeNull();
    await c.connect();
    expect(c.outputSink()).toBeNull();
    const s = relay.sockets[0]!;
    s.open();
    expect(c.outputSink()).toMatchObject({ kind: 'ws-frames', url: 'ws://node/ws', slots: [{ start: 10, count: 12 }] });

    // Until the host took over, `onEngineState` must not double the frames.
    c.onEngineState({ bpm: 120, elapsedMs: 0, beatTime: 0, dmxBuffer: new Uint8Array(512) });
    expect(s.sent).toHaveLength(1);

    await c.disconnect();
    expect(s.closed).toBe(true);
    expect(c.outputSink()).toBeNull();
  });

  it('retries after a close and reconnects through a new relay', async () => {
    addStrip();
    const relay = fakeSinkSockets();
    const c = WsStripConnector.fromConfig('n', CONFIG, relay.open);
    await c.connect();
    relay.sockets[0]!.open();
    const rev = c.sinkRevision.value;

    relay.sockets[0]!.drop(1006, 'engine restarted');
    expect(c.status.value).toBe('connecting');
    expect(c.outputSink()).toBeNull();
    expect(c.sinkRevision.value).toBeGreaterThan(rev);
    expect(c.logs.some(l => l.text.includes('[ws] closed'))).toBe(true);

    vi.advanceTimersByTime(2000);
    expect(relay.sockets).toHaveLength(2);
    relay.sockets[1]!.open();
    expect(c.status.value).toBe('connected');
    expect(relay.sockets[1]!.readyCalls).toEqual([true]);
    expect(c.outputSink()).not.toBeNull();
    await c.disconnect();
  });

  it('times out a relay that never opens and retries', async () => {
    addStrip();
    const relay = fakeSinkSockets();
    const c = WsStripConnector.fromConfig('n', CONFIG, relay.open);
    c.autoReconnect.value = true;
    await c.connect();
    vi.advanceTimersByTime(5000);
    expect(relay.sockets[0]!.closed).toBe(true);
    expect(c.errorMessage.value).toBe('Connect timeout');
    expect(c.status.value).toBe('connecting');
    vi.advanceTimersByTime(2000);
    expect(relay.sockets).toHaveLength(2);
    await c.disconnect();
  });

  it('stops refreshing slots after a disconnect', async () => {
    const f = addStrip();
    const relay = fakeSinkSockets();
    const c = WsStripConnector.fromConfig('n', CONFIG, relay.open);
    await c.connect();
    relay.sockets[0]!.open();
    await c.disconnect();
    const rev = c.sinkRevision.value;
    f.startAddress = 200;
    vi.advanceTimersByTime(5000);
    expect(c.sinkRevision.value).toBe(rev);
  });
});

// ── Direct fallback ─────────────────────────────────

describe('WebSocket strip node, direct fallback', () => {
  it('opens its own WebSocket and sends the frames from onEngineState', async () => {
    addStrip();
    const c = WsStripConnector.fromConfig('n', CONFIG, () => null);
    await c.connect();
    const ws = directSockets[0]!;
    ws.emit('open');
    expect(c.status.value).toBe('connected');
    expect(c.relayed).toBe(false);
    expect(c.outputSink()).toBeNull();
    expect(ws.sent).toEqual([versionRequest()]);

    c.onEngineState({ bpm: 120, elapsedMs: 0, beatTime: 0, dmxBuffer: new Uint8Array(512) });
    expect(ws.sent.slice(1).map(p => p[2])).toEqual([TYPE_STRIP_SLOTS, TYPE_PIXEL_FRAME]);

    ws.emit('message', { data: '[version] 2.0.0' });
    expect(c.firmwareVersion.value).toBe('2.0.0');
    await c.disconnect();
    expect(ws.closed).toBe(true);
  });

  it('retries once per failure (error followed by close)', async () => {
    addStrip();
    const c = WsStripConnector.fromConfig('n', CONFIG, () => null);
    await c.connect();
    directSockets[0]!.emit('open');
    directSockets[0]!.emit('error');
    directSockets[0]!.emit('close');
    expect(c.errorMessage.value).toBe('WebSocket error');
    expect(c.logs.filter(l => l.text.includes('retry in'))).toHaveLength(1);
    vi.advanceTimersByTime(2000);
    expect(directSockets).toHaveLength(2);
    await c.disconnect();
  });

  it('falls back when no host is installed', () => {
    const shared = globalThis.__PIXELMAPPER_SHARED__;
    globalThis.__PIXELMAPPER_SHARED__ = undefined;
    try {
      const socket = openNodeSocket('ws://node/ws', { onOpen() {}, onText() {}, onError() {}, onClose() {} }, hostSinkSocketOpener);
      expect(socket.relayed).toBe(false);
      expect(directSockets).toHaveLength(1);
      socket.close();
    }
    finally {
      globalThis.__PIXELMAPPER_SHARED__ = shared;
    }
  });
});

/**
 * Output sinks of the ESP connectors (ADR 0005 D2): each spec describes
 * exactly what the legacy path sends — serial DMX nodes (universe map + DMX
 * frames), the ESP-NOW bridge (one fixture's color) and WebSocket strip
 * nodes (strip slots + pixel frames, only while the engine host owns the
 * node's socket) — and `sinkRevision` follows changes.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { Json, Platform, SerialApi, SerialPortHandle } from '@pixelmapper/extension-api';
import { installSharedGlobals } from '~/utils/extensions/shared-globals';
import { registerExtension, resetRegistry } from '~/utils/extensions/registry';
import { createKindFixture, getKind } from '~/utils/kinds/kind-host';
import { useEngineStore } from '~/stores/engine-store';
import strips from '../neopixel-strip/extension';
import { EspSerialConnector } from './serial-connector';
import { EspNowBridgeConnector, SINK_LAYOUT_REFRESH_MS } from './espnow-bridge-connector';
import { LAYOUT_REFRESH_MS, WsStripConnector } from './ws-strip-connector';
import { fakeSinkSockets } from './testing/fake-sink-sockets';

/** WebSocket that opens in the next task. */
class FakeWebSocket {
  static OPEN = 1;
  readyState = 1;
  binaryType = '';
  onopen = null; onmessage = null; onclose = null; onerror = null;
  private handlers: Record<string, (ev?: unknown) => void> = {};
  constructor(public url: string) { setTimeout(() => this.handlers.open?.(), 0); }
  addEventListener(type: string, cb: (ev?: unknown) => void) { this.handlers[type] = cb; }
  send() {}
  close() {}
}

/** Serial port that boots right away and accepts every write. */
function fakeSerial(boot: string): SerialApi {
  return {
    requestPort: async (): Promise<SerialPortHandle> => ({
      open: async (_opts, ev) => {
        setTimeout(() => ev.onData(new TextEncoder().encode(boot)), 0);
        return { write: async () => {}, close: async () => {} };
      },
    }),
  };
}

/** Lets pending tasks run. */
const flush = () => new Promise(r => setTimeout(r, 5));

beforeAll(() => {
  vi.stubGlobal('Worker', class { postMessage() {} terminate() {} onmessage = null; onerror = null; });
  vi.stubGlobal('WebSocket', FakeWebSocket);
  // Firmware release checks fail fast (offline).
  vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline'); }));
});

beforeEach(() => {
  setActivePinia(createPinia());
  resetRegistry();
});

/** Host with a serial port answering `boot`. */
function installHost(boot: string) {
  const platform: Platform = { kind: 'web', serial: fakeSerial(boot), midi: null, artnetBridge: null };
  installSharedGlobals({ platform });
  registerExtension(strips);
}

describe('ESP serial DMX node sink', () => {
  it('describes universe map + DMX frames of the open port, null while closed or flashing', async () => {
    installHost('[boot] ok\n');
    const c = EspSerialConnector.fromConfig('esp-1', { outputCount: 3, outputMapping: [2, 0, 5] });
    expect(c.outputSink()).toBeNull();

    const rev = c.sinkRevision.value;
    await c.connect();
    expect(c.status.value).toBe('connected');
    expect(c.sinkRevision.value).toBeGreaterThan(rev);
    const spec = c.outputSink();
    expect(spec).toEqual({ kind: 'serial-esp', encoding: 'esp-dmx', portToken: 'esp-1#1', universes: [2, 5] });

    // Mapping changes bump the revision.
    const r2 = c.sinkRevision.value;
    c.setOutputUniverse(1, 3);
    expect(c.sinkRevision.value).toBeGreaterThan(r2);
    expect(c.outputSink()).toMatchObject({ universes: [2, 3, 5] });

    // OTA owns the port while flashing.
    c.isFlashing.value = true;
    expect(c.outputSink()).toBeNull();
    c.isFlashing.value = false;

    // A reopen gets a new port token.
    await c.disconnect();
    expect(c.outputSink()).toBeNull();
    await c.connect();
    expect(c.outputSink()).toMatchObject({ portToken: 'esp-1#2' });
    await c.disconnect();
  });
});

describe('ESP serial port token', () => {
  it('uses the platform connection token when there is one (desktop, ADR 0005 P6)', async () => {
    let n = 0;
    const serial: SerialApi = {
      requestPort: async (): Promise<SerialPortHandle> => ({
        open: async (_opts, ev) => {
          setTimeout(() => ev.onData(new TextEncoder().encode('[boot] ok\n')), 0);
          return { portToken: `native-serial:${++n}`, write: async () => {}, close: async () => {} };
        },
      }),
    };
    installSharedGlobals({ platform: { kind: 'tauri', serial, midi: null, artnetBridge: null } as Platform });
    const c = EspSerialConnector.fromConfig('esp-2', { outputCount: 1, outputMapping: [1] });
    await c.connect();
    expect(c.outputSink()).toMatchObject({ portToken: 'native-serial:1' });
    await c.disconnect();
    await c.connect();
    expect(c.outputSink()).toMatchObject({ portToken: 'native-serial:2' });
    await c.disconnect();
  });
});

describe('ESP-NOW bridge sink', () => {
  it('describes the fixture color channels with the heartbeat', async () => {
    installHost('[boot] bridge\n');
    const store = useEngineStore();
    const f = createKindFixture(getKind('neopixel-strip')!.def, { id: 'strip-1', config: { shapeType: 'line', ledCount: 1, ledsPerMeter: 1, groupSize: 1, chipType: 'WS2812B', clockwise: true, points: [] } as Json });
    f.startAddress = 21;
    store.sceneNodes.push(f);

    const c = EspNowBridgeConnector.fromConfig('now-1', { fixtureId: 'strip-1' });
    await c.connect();
    expect(c.status.value).toBe('connected');
    // A one-pixel RGB strip at address 21: R/G/B at indices 20–22, no dimmer.
    expect(c.outputSink()).toEqual({ kind: 'serial-esp', encoding: 'esp-color', portToken: 'now-1#1', channels: { r: 20, g: 21, b: 22, dimmer: -1 }, heartbeatMs: 1000 });

    // A cleared fixture → no sink, and the revision told the host.
    const rev = c.sinkRevision.value;
    c.applyConfig({ fixtureId: null });
    expect(c.sinkRevision.value).toBeGreaterThan(rev);
    expect(c.outputSink()).toBeNull();
    await c.disconnect();
  });
});

describe('ESP-NOW bridge re-patch while its sink runs (ADR 0005 P7)', () => {
  it('re-reads the layout on a timer (no onEngineState) and bumps sinkRevision on a re-patch', async () => {
    installHost('[boot] bridge\n');
    const store = useEngineStore();
    const f = createKindFixture(getKind('neopixel-strip')!.def, { id: 'strip-1', config: { shapeType: 'line', ledCount: 1, ledsPerMeter: 1, groupSize: 1, chipType: 'WS2812B', clockwise: true, points: [] } as Json });
    f.startAddress = 21;
    store.sceneNodes.push(f);
    const c = EspNowBridgeConnector.fromConfig('now-1', { fixtureId: 'strip-1' });
    await c.connect();
    vi.useFakeTimers();
    try {
      c.onSinkRunning(true);
      vi.advanceTimersByTime(SINK_LAYOUT_REFRESH_MS);
      const rev = c.sinkRevision.value;

      // Re-patch without any engine state reaching the connector.
      (store.sceneNodes.at(-1) as typeof f).startAddress = 101;
      vi.advanceTimersByTime(SINK_LAYOUT_REFRESH_MS);
      expect(c.sinkRevision.value).toBeGreaterThan(rev);
      expect(c.outputSink()?.channels).toEqual({ r: 100, g: 101, b: 102, dimmer: -1 });

      // Unchanged layout: no bump; stopped sink: timer gone.
      const after = c.sinkRevision.value;
      vi.advanceTimersByTime(3 * SINK_LAYOUT_REFRESH_MS);
      expect(c.sinkRevision.value).toBe(after);
      c.onSinkRunning(false);
      expect(vi.getTimerCount()).toBe(0);
    }
    finally {
      vi.useRealTimers();
    }
    await c.disconnect();
  });
});

describe('WebSocket strip node sink', () => {
  it('describes the strip slots as pixel frames to the node URL while relayed', async () => {
    installHost('');
    const store = useEngineStore();
    const f = createKindFixture(getKind('neopixel-strip')!.def, { id: 'strip-1', config: { shapeType: 'line', ledCount: 4, ledsPerMeter: 4, groupSize: 1, chipType: 'WS2812B', clockwise: true, points: [] } as Json });
    f.startAddress = 11;
    store.sceneNodes.push(f);

    // The engine host owns the node's socket (fake relay).
    const relay = fakeSinkSockets();
    const c = WsStripConnector.fromConfig('ws-1', { url: 'ws://node/ws', fixtureSlots: [{ fixtureId: 'strip-1', pin: 7 }] }, relay.open);
    expect(c.outputSink()).toBeNull();
    vi.useFakeTimers();
    try {
      await c.connect();
      // Not open yet → no sink.
      expect(c.outputSink()).toBeNull();
      const rev = c.sinkRevision.value;
      relay.sockets[0]!.open();
      expect(c.status.value).toBe('connected');
      expect(c.sinkRevision.value).toBeGreaterThan(rev);
      expect(c.outputSink()).toEqual({
        kind: 'ws-frames',
        url: 'ws://node/ws',
        encoding: 'esp-pixels',
        slots: [{ start: 10, count: 12, layout: { pin: 7, chipType: 'WS2812B', ledCount: 4, groupSize: 1, ledsPerMeter: 4 } }],
      });

      // The periodic slot refresh notices a re-patched strip (no `onEngineState` while relayed).
      const r2 = c.sinkRevision.value;
      f.startAddress = 101;
      vi.advanceTimersByTime(LAYOUT_REFRESH_MS);
      expect(c.sinkRevision.value).toBeGreaterThan(r2);
      expect(c.outputSink()?.slots[0]?.start).toBe(100);

      // Unchanged slots → no further bumps.
      const r3 = c.sinkRevision.value;
      vi.advanceTimersByTime(LAYOUT_REFRESH_MS * 3);
      expect(c.sinkRevision.value).toBe(r3);

      await c.disconnect();
      expect(c.outputSink()).toBeNull();
    }
    finally {
      vi.useRealTimers();
    }
  });

  it('has no sink on its own WebSocket (legacy path)', async () => {
    installHost('');
    const c = WsStripConnector.fromConfig('ws-2', { url: 'ws://node/ws', fixtureSlots: [{ fixtureId: 'strip-1', pin: 7 }] }, () => null);
    await c.connect();
    await flush();
    expect(c.status.value).toBe('connected');
    expect(c.outputSink()).toBeNull();
    await c.disconnect();
  });
});

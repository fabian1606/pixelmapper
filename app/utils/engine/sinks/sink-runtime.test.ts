/**
 * Worker sink runtime (ADR 0005 P3) end to end on the main-thread relay
 * (`SinkSocketRelays`, real `MessageChannel`) and a fake WebSocket:
 * control traffic in both directions, Art-Net frame sets with the worker's
 * own `dmxRoutes`, interception of its results, readiness, backpressure,
 * statistics and the close paths.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ArtNetSinkRoute, OutputSinkEvent, SinkSocketHandlers } from '@pixelmapper/extension-api';
import { decodeFrameSet, encodeFrameSet as connectorEncodeFrameSet } from '../../../../extensions/connector-artnet/bridge/frame-set';
import { SinkSocketRelays } from '../sink-socket-relay';
import type { SinkAssignment } from '../engine-host';
import { SinkRuntime, STATS_INTERVAL_MS } from './sink-runtime';
import { MAX_BUFFERED_BYTES } from './relay-socket';
import { encodeFrameSet, universeFrameSetSize, writeUniverseFrameSet } from './frame-set';
import { WORKER_ID_BASE, targetProblem } from './artnet-driver';

// ── Fakes ──────────────────────────────────────

/** Fake WebSocket: records sends, lets the test open/close/message it. */
class FakeWebSocket {
  static all: FakeWebSocket[] = [];
  readyState = 0;
  bufferedAmount = 0;
  binaryType = 'blob';
  sent: Array<string | Uint8Array> = [];
  private listeners = new Map<string, Array<(e: unknown) => void>>();
  constructor(readonly url: string) { FakeWebSocket.all.push(this); }
  addEventListener(type: string, cb: (e: unknown) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(cb);
    this.listeners.set(type, list);
  }
  send(data: string | ArrayBuffer | Uint8Array) {
    this.sent.push(typeof data === 'string' ? data : new Uint8Array(data instanceof ArrayBuffer ? data : data.slice()));
  }
  close() { this.readyState = 3; }
  fire(type: string, e: unknown = {}) { for (const cb of this.listeners.get(type) ?? []) cb(e); }
  open() { this.readyState = 1; this.fire('open'); }
  peerClose(code = 1006) { this.readyState = 3; this.fire('close', { code, reason: '' }); }
  texts() { return this.sent.filter((d): d is string => typeof d === 'string'); }
  binaries() { return this.sent.filter((d): d is Uint8Array => typeof d !== 'string'); }
}

/** Lets MessagePort deliveries run. */
const flush = () => new Promise(r => setTimeout(r, 0));

const URL = 'ws://127.0.0.1:7777';

function setup() {
  FakeWebSocket.all = [];
  const events: OutputSinkEvent[] = [];
  const runtime = new SinkRuntime({ emit: e => events.push(e), WebSocketImpl: FakeWebSocket as unknown as new (url: string) => WebSocket });
  const relays = new SinkSocketRelays((url, port) => runtime.openSocket(url, port as never));
  const log: string[] = [];
  const handlers: SinkSocketHandlers = {
    onOpen: () => log.push('open'),
    onMessage: d => log.push(typeof d === 'string' ? `text:${d}` : `bin:${d.length}`),
    onClose: (code) => log.push(`close:${code}`),
  };
  return { runtime, relays, events, log, handlers };
}

/** A universe frame of `n` universes with slot 1 of universe u = u. */
function frame(n: number): Uint8Array {
  const dmx = new Uint8Array(512 * n);
  for (let u = 1; u <= n; u++) dmx[(u - 1) * 512] = u;
  return dmx;
}

/** An Art-Net sink on the test bridge. */
const sink = (connectorId: string, routes: ArtNetSinkRoute[]): SinkAssignment => ({
  connectorId,
  spec: { kind: 'artnet', bridge: { transport: 'websocket', url: URL }, routes, sync: true },
});

afterEach(() => { vi.restoreAllMocks(); });

// ── Tests ──────────────────────────────────────

describe('frame-set parity', () => {
  it('encodes byte for byte like the connector', () => {
    const a = new Uint8Array(512).map((_, i) => i & 0xff);
    const entries = [{ route: 1, data: a }, { route: 300, data: a.subarray(0, 10) }, { route: 0, data: a }, { route: 2, data: new Uint8Array(0) }, { route: 3, data: new Uint8Array(600) }];
    for (const sync of [true, false]) expect(encodeFrameSet(entries, sync)).toEqual(connectorEncodeFrameSet(entries, sync));
  });
});

describe('universe frame-set writer', () => {
  it('writes the same bytes as encodeFrameSet into a reused buffer', () => {
    const dmx = Uint8Array.from({ length: 512 * 4 }, (_, i) => (i * 13) & 0xff);
    const routes = Uint16Array.from([3, 1, 65535]);
    const offsets = Uint32Array.from([1024, 0, 1536]);
    const out = new Uint8Array(universeFrameSetSize(3)).fill(0xee);
    for (const sync of [true, false]) {
      writeUniverseFrameSet(out, routes, offsets, dmx, sync);
      const entries = [...routes].map((route, i) => ({ route, data: dmx.subarray(offsets[i]!, offsets[i]! + 512) }));
      expect(out).toEqual(connectorEncodeFrameSet(entries, sync));
    }
  });
});

describe('Art-Net target checks', () => {
  it('refuses what the bridge would reject', () => {
    expect(targetProblem({ nodeId: 'n', portAddress: 1 }, [])).toBeNull();
    expect(targetProblem({ nodeId: '', portAddress: 1 }, [])).toMatch(/node id/);
    expect(targetProblem({ ip: '10.0.0.5', portAddress: 40000 }, [])).toMatch(/out of range/);
    expect(targetProblem({ ip: 'x', portAddress: 1 }, [])).toMatch(/IPv4/);
    expect(targetProblem({ ip: '10.0.0.255', portAddress: 1 }, [{ ip: '10.0.0.2', mask: '255.255.255.0' }])).toMatch(/broadcast/);
  });
});

describe('SinkRuntime with relays', () => {
  it('relays control traffic both ways and sends frame sets only once ready, routes first', async () => {
    const { runtime, relays, log, handlers } = setup();
    runtime.setSinks([sink('a', [{ universe: 1, target: { nodeId: 'N1', portAddress: 0 } }, { universe: 2, target: { ip: '10.0.0.9', portAddress: 1 } }])]);
    const socket = relays.openSocket(URL, handlers);
    await flush();
    const ws = FakeWebSocket.all[0]!;
    ws.open();
    await flush();
    expect(log).toEqual(['open']);
    expect(socket.isOpen).toBe(true);

    // Control text goes out unchanged; frames wait for `ready`.
    socket.send('{"type":"hello","id":1}');
    await flush();
    runtime.frame(frame(2), 1000);
    expect(ws.texts()).toEqual(['{"type":"hello","id":1}']);
    expect(ws.binaries()).toHaveLength(0);

    socket.setReady(true);
    await flush();
    runtime.frame(frame(2), 1016);
    const [routes] = ws.texts().slice(1).map(t => JSON.parse(t));
    expect(routes).toMatchObject({ type: 'dmxRoutes', id: WORKER_ID_BASE });
    expect(routes.routes).toEqual([{ route: 1, nodeId: 'N1', portAddress: 0 }, { route: 2, ip: '10.0.0.9', portAddress: 1 }]);
    // dmxRoutes precedes the first frame set in the same socket.
    expect(typeof ws.sent[1]).toBe('string');
    const set = decodeFrameSet(ws.binaries()[0]!)!;
    expect(set.sync).toBe(true);
    expect(set.entries.map(e => [e.route, e.data[0]])).toEqual([[1, 1], [2, 2]]);

    // The result of the worker's command is consumed; bridge events are relayed.
    ws.fire('message', { data: JSON.stringify({ type: 'result', id: WORKER_ID_BASE, result: {} }) });
    ws.fire('message', { data: '{"type":"nodes","nodes":[]}' });
    await flush();
    expect(log).toEqual(['open', 'text:{"type":"nodes","nodes":[]}']);

    // Next frame: no second table.
    runtime.frame(frame(2), 1032);
    expect(ws.texts()).toHaveLength(2);
    expect(ws.binaries()).toHaveLength(2);
  });

  it('merges sinks of one bridge into one frame set and resends routes when they change or the socket reconnects', async () => {
    const { runtime, relays, handlers } = setup();
    runtime.setSinks([sink('a', [{ universe: 1, target: { nodeId: 'N1', portAddress: 0 } }]), sink('b', [{ universe: 3, target: { nodeId: 'N2', portAddress: 5 } }])]);
    const socket = relays.openSocket(URL, handlers);
    await flush();
    FakeWebSocket.all[0]!.open();
    socket.setReady(true);
    await flush();
    runtime.frame(frame(3), 0);
    const ws = FakeWebSocket.all[0]!;
    expect(decodeFrameSet(ws.binaries()[0]!)!.entries.map(e => e.route)).toEqual([1, 2]);

    // A universe beyond the rendered frame is skipped.
    runtime.frame(frame(2), 16);
    expect(decodeFrameSet(ws.binaries()[1]!)!.entries.map(e => e.route)).toEqual([1]);

    // Route change → new table before the next set, existing ids kept.
    runtime.setSinks([sink('a', [{ universe: 1, target: { nodeId: 'N1', portAddress: 0 } }])]);
    runtime.frame(frame(3), 32);
    expect(JSON.parse(ws.texts().at(-1)!).routes).toEqual([{ route: 1, nodeId: 'N1', portAddress: 0 }]);

    // Reconnect: new socket, table again once ready.
    ws.peerClose();
    await flush();
    const again = relays.openSocket(URL, handlers);
    await flush();
    const ws2 = FakeWebSocket.all[1]!;
    ws2.open();
    again.setReady(true);
    await flush();
    runtime.frame(frame(3), 48);
    expect(JSON.parse(ws2.texts()[0]!).type).toBe('dmxRoutes');
    expect(ws2.binaries()).toHaveLength(1);
  });

  it('empties the bridge route table when the last sink of a bridge goes (hand-over to legacy)', async () => {
    const { runtime, relays, handlers } = setup();
    runtime.setSinks([sink('a', [{ universe: 1, target: { nodeId: 'N1', portAddress: 0 } }])]);
    const socket = relays.openSocket(URL, handlers);
    await flush();
    FakeWebSocket.all[0]!.open();
    socket.setReady(true);
    await flush();
    runtime.frame(frame(1), 0);
    const ws = FakeWebSocket.all[0]!;
    expect(JSON.parse(ws.texts().at(-1)!).routes).toHaveLength(1);

    // The relay stays open for the connector; the bridge must not keep refreshing the routes.
    runtime.setSinks([]);
    expect(JSON.parse(ws.texts().at(-1)!)).toMatchObject({ type: 'dmxRoutes', routes: [] });
    const sent = ws.sent.length;
    runtime.frame(frame(1), 16);
    expect(ws.sent).toHaveLength(sent);
  });

  it('drops frames under backpressure and reports fps / drops per connector', async () => {
    const { runtime, relays, handlers, events } = setup();
    runtime.setSinks([sink('a', [{ universe: 1, target: { nodeId: 'N1', portAddress: 0 } }])]);
    const socket = relays.openSocket(URL, handlers);
    await flush();
    const ws = FakeWebSocket.all[0]!;
    ws.open();
    socket.setReady(true);
    await flush();
    for (let i = 0; i < 10; i++) runtime.frame(frame(1), 1000 + i * 25);
    ws.bufferedAmount = MAX_BUFFERED_BYTES + 1;
    for (let i = 10; i < 14; i++) runtime.frame(frame(1), 1000 + i * 25);
    ws.bufferedAmount = 0;
    runtime.frame(frame(1), 1000 + STATS_INTERVAL_MS + 1);
    const stats = events.filter(e => e.type === 'sink.stats');
    expect(stats).toHaveLength(1);
    expect(stats[0]).toMatchObject({ connectorId: 'a', drops: 4, lastSendAt: 1000 + STATS_INTERVAL_MS + 1 });
    expect((stats[0] as { fps: number }).fps).toBe(11);
  });

  it('scales the backpressure limit with the frame set: ~1 MB sets go out while at most one older set is queued', async () => {
    const { runtime, relays, handlers, events } = setup();
    const n = 1960;
    runtime.setSinks([sink('a', Array.from({ length: n }, (_, i) => ({ universe: i + 1, target: { ip: '10.0.0.9', portAddress: i } })))]);
    const socket = relays.openSocket(URL, handlers);
    await flush();
    const ws = FakeWebSocket.all[0]!;
    ws.open();
    socket.setReady(true);
    await flush();
    const dmx = frame(n);
    runtime.frame(dmx, 1000);
    const size = ws.binaries()[0]!.length;
    expect(size).toBeGreaterThan(MAX_BUFFERED_BYTES);
    // Half a set still queued (> 256 KiB): sent (a fixed 256 KiB limit dropped it).
    ws.bufferedAmount = size / 2;
    runtime.frame(dmx, 1016);
    // More than one whole set queued: dropped (latest state wins, counted).
    ws.bufferedAmount = size + 1;
    runtime.frame(dmx, 1032);
    ws.bufferedAmount = 0;
    runtime.frame(dmx, 1000 + STATS_INTERVAL_MS);
    expect(ws.binaries()).toHaveLength(3);
    expect(events.find(e => e.type === 'sink.stats')).toMatchObject({ drops: 1 });
    // Every set carries all universes, byte for byte.
    const set = decodeFrameSet(ws.binaries()[2]!)!;
    expect(set.entries).toHaveLength(n);
    expect(set.entries[n - 1]).toMatchObject({ route: n });
    expect(set.entries[n - 1]!.data).toEqual(dmx.subarray((n - 1) * 512, n * 512));
  });

  it('allocates route ids like before (smallest free id, kept ids stable) and plans per frame length', async () => {
    const { runtime, relays, handlers } = setup();
    const t = (p: number) => ({ nodeId: 'N', portAddress: p });
    runtime.setSinks([sink('a', [{ universe: 1, target: t(1) }, { universe: 2, target: t(2) }, { universe: 3, target: t(3) }])]);
    runtime.setSinks([sink('a', [{ universe: 1, target: t(1) }, { universe: 3, target: t(3) }, { universe: 4, target: t(4) }, { universe: 5, target: t(5) }])]);
    const socket = relays.openSocket(URL, handlers);
    await flush();
    const ws = FakeWebSocket.all[0]!;
    ws.open();
    socket.setReady(true);
    await flush();
    runtime.frame(frame(5), 0);
    // Route 2 was dropped while 4 and 5 were added: ids 1 and 3 stay; the ids of
    // the previous table (incl. 2) count as taken during the rebuild, so the new ones get 4 and 5.
    expect(JSON.parse(ws.texts()[0]!).routes.map((r: { route: number; portAddress: number }) => [r.portAddress, r.route])).toEqual([[1, 1], [3, 3], [4, 4], [5, 5]]);
    // Next rebuild: id 2 is free again and is the smallest.
    runtime.setSinks([sink('a', [{ universe: 1, target: t(1) }, { universe: 3, target: t(3) }, { universe: 4, target: t(4) }, { universe: 5, target: t(5) }, { universe: 2, target: t(6) }])]);
    runtime.frame(frame(5), 0);
    expect(JSON.parse(ws.texts().at(-1)!).routes.map((r: { route: number; portAddress: number }) => [r.portAddress, r.route])).toEqual([[1, 1], [3, 3], [4, 4], [5, 5], [6, 2]]);
    expect(decodeFrameSet(ws.binaries().at(-1)!)!.entries.map(e => [e.route, e.data[0]])).toEqual([[1, 1], [3, 3], [4, 4], [5, 5], [2, 2]]);
    // A shorter frame re-plans: universes past it are left out.
    runtime.frame(frame(3), 16);
    expect(decodeFrameSet(ws.binaries().at(-1)!)!.entries.map(e => e.route)).toEqual([1, 3, 2]);
  });

  it('reports a rejected route table and refused targets as non-fatal sink errors', async () => {
    const { runtime, relays, handlers, events } = setup();
    runtime.setSinks([sink('a', [{ universe: 1, target: { ip: '255.255.255.255', portAddress: 0 } }, { universe: 1, target: { nodeId: 'N1', portAddress: 0 } }])]);
    expect(events).toMatchObject([{ type: 'sink.error', connectorId: 'a', fatal: false }]);
    const socket = relays.openSocket(URL, handlers);
    await flush();
    const ws = FakeWebSocket.all[0]!;
    ws.open();
    socket.setReady(true);
    await flush();
    runtime.frame(frame(1), 0);
    const table = JSON.parse(ws.texts()[0]!);
    expect(table.routes).toEqual([{ route: 1, nodeId: 'N1', portAddress: 0 }]);
    ws.fire('message', { data: JSON.stringify({ type: 'error', id: table.id, code: 'badRequest', message: 'nope' }) });
    expect(events.at(-1)).toMatchObject({ type: 'sink.error', connectorId: 'a', message: 'DMX routes rejected: nope', fatal: false });
  });

  it('closes: peer close reaches the connector; connector close and replacement close the WebSocket', async () => {
    const { runtime, relays, handlers, log } = setup();
    const s1 = relays.openSocket(URL, handlers);
    await flush();
    FakeWebSocket.all[0]!.open();
    await flush();
    FakeWebSocket.all[0]!.peerClose(1001);
    await flush();
    expect(log).toEqual(['open', 'close:1001']);
    expect(s1.isOpen).toBe(false);
    expect(relays.size).toBe(0);

    const s2 = relays.openSocket(URL, handlers);
    await flush();
    s2.close();
    await flush();
    expect(FakeWebSocket.all[1]!.readyState).toBe(3);
    expect(log).toEqual(['open', 'close:1001']); // no handler after close()

    relays.openSocket(URL, handlers);
    await flush();
    relays.openSocket(URL, handlers);
    await flush();
    // The second socket for the URL replaced the first.
    expect(FakeWebSocket.all[2]!.readyState).toBe(3);
    expect(log.at(-1)).toBe('close:1000');
    runtime.dispose();
  });

  it('ignores sinks the worker cannot run', () => {
    const { runtime, events } = setup();
    runtime.setSinks([
      { connectorId: 's', spec: { kind: 'serial-esp', encoding: 'esp-dmx', portToken: 's#1', universes: [1] } },
      { connectorId: 'p', spec: { kind: 'artnet', bridge: { transport: 'in-process' }, routes: [], sync: true } },
    ]);
    runtime.frame(frame(1), 0);
    runtime.frame(frame(1), STATS_INTERVAL_MS + 1);
    expect(events).toEqual([]);
  });
});

/**
 * `OutputRouter` (ADR 0005 D2): collects connectors' output sinks, forwards
 * only changed sets to the engine host, follows `sinkRevision`, the
 * connector set and reactive sink inputs, tells connectors when their sink
 * starts / stops running, and maps `sink.error` / `sink.stats` back onto
 * connector status and logs.
 */
import { describe, expect, it } from 'vitest';
import { nextTick, ref, shallowReactive } from 'vue';
import { ConnectorBase, type Connector, type OutputSinkSpec } from '@pixelmapper/extension-api';
import { applySinkEvent, collectSinks, createOutputRouter, createSinkEventState, SINK_ERROR_LOG_INTERVAL_MS } from './output-router';
import type { SinkAssignment } from './engine-host';

/** Connector whose sink is a plain field (non-reactive) behind `sinkRevision`. */
class TestConnector extends ConnectorBase {
  readonly meta = { type: 'test', label: 'Test' };
  spec: OutputSinkSpec | null = null;
  async connect() { this.status.value = 'connected'; }
  async disconnect() { this.status.value = 'disconnected'; }
  override outputSink() { return this.spec; }
  /** Changes the spec and tells the host. */
  setSpec(spec: OutputSinkSpec | null) { this.spec = spec; this.bumpSinkRevision(); }
}

const DMX = (token: string, universes: number[]): OutputSinkSpec => ({ kind: 'serial-esp', encoding: 'esp-dmx', portToken: token, universes });

describe('collectSinks', () => {
  it('collects non-null specs in connector order and skips a throwing connector', () => {
    const a = new TestConnector('a');
    const b = new TestConnector('b');
    const c = new TestConnector('c');
    a.spec = DMX('a#1', [1]);
    c.spec = DMX('c#1', [2]);
    const broken = { ...b, id: 'x', outputSink: () => { throw new Error('bad'); } } as unknown as Connector;
    const errors: string[] = [];
    expect(collectSinks([a, b, broken, c], conn => errors.push(conn.id))).toEqual([
      { connectorId: 'a', spec: DMX('a#1', [1]) },
      { connectorId: 'c', spec: DMX('c#1', [2]) },
    ]);
    expect(errors).toEqual(['x']);
  });

  it('treats connectors without the optional API as legacy', () => {
    const legacy = { id: 'l' } as unknown as Connector;
    expect(collectSinks([legacy])).toEqual([]);
  });
});

describe('createOutputRouter', () => {
  /** A router over a reactive connector list, recording `setSinks` calls. */
  function setup() {
    const list = shallowReactive<Connector[]>([]);
    const calls: SinkAssignment[][] = [];
    const router = createOutputRouter({ connectors: () => list, setSinks: s => calls.push(s) });
    return { list, calls, router };
  }

  it('forwards changes on sinkRevision, connector add/remove; skips unchanged sets', async () => {
    const { list, calls, router } = setup();
    expect(calls).toEqual([]); // empty set = what the host starts with

    const a = new TestConnector('a');
    a.spec = DMX('a#1', [1]);
    list.push(a);
    await nextTick();
    expect(calls).toEqual([[{ connectorId: 'a', spec: DMX('a#1', [1]) }]]);

    // A plain field change is invisible until the revision bumps.
    a.spec = DMX('a#1', [1, 2]);
    await nextTick();
    expect(calls).toHaveLength(1);
    a.setSpec(DMX('a#1', [1, 2]));
    await nextTick();
    expect(calls.at(-1)).toEqual([{ connectorId: 'a', spec: DMX('a#1', [1, 2]) }]);

    // A bump without a change costs the host nothing.
    a.setSpec(DMX('a#1', [1, 2]));
    await nextTick();
    expect(calls).toHaveLength(2);

    // null = legacy path → the sink disappears.
    a.setSpec(null);
    await nextTick();
    expect(calls.at(-1)).toEqual([]);

    a.setSpec(DMX('a#2', [3]));
    await nextTick();
    list.splice(0, 1);
    await nextTick();
    expect(calls.at(-1)).toEqual([]);
    router.stop();
  });

  it('also follows reactive state read by outputSink()', async () => {
    const { list, calls, router } = setup();
    const universe = ref(1);
    const c = { id: 'r', meta: { type: 'r', label: 'R' }, outputSink: () => DMX('r#1', [universe.value]) } as unknown as Connector;
    list.push(c);
    await nextTick();
    universe.value = 4;
    await nextTick();
    expect(calls.map(s => (s[0]!.spec as { universes: number[] }).universes)).toEqual([[1], [4]]);
    router.stop();
  });

  it('running() lists connectors whose sink the host supports (the rest stay legacy)', async () => {
    const list = shallowReactive<Connector[]>([]);
    const router = createOutputRouter({
      connectors: () => list,
      setSinks: () => {},
      supportsSink: spec => spec.kind === 'artnet',
    });
    const a = new TestConnector('a');
    const b = new TestConnector('b');
    a.spec = { kind: 'artnet', bridge: { transport: 'in-process' }, routes: [], sync: true };
    b.spec = DMX('b#1', [1]);
    list.push(a, b);
    await nextTick();
    expect([...router.running()]).toEqual(['a']);
    a.setSpec(null);
    await nextTick();
    expect([...router.running()]).toEqual([]);
    router.stop();
  });

  it('tells connectors entering / leaving running() via onSinkRunning, after setSinks', async () => {
    const list = shallowReactive<Connector[]>([]);
    const log: string[] = [];
    const router = createOutputRouter({
      connectors: () => list,
      setSinks: s => log.push(`setSinks:${s.map(x => x.connectorId).join(',')}`),
      supportsSink: spec => spec.kind === 'artnet',
    });
    const ARTNET: OutputSinkSpec = { kind: 'artnet', bridge: { transport: 'in-process' }, routes: [], sync: true };
    const a = new TestConnector('a');
    const b = new TestConnector('b');
    const spy = (c: TestConnector) => {
      const base = c.onSinkRunning.bind(c);
      c.onSinkRunning = (running) => { log.push(`${c.id}:${running}`); base(running); };
    };
    spy(a);
    spy(b);
    a.spec = ARTNET;
    b.spec = DMX('b#1', [1]); // not supported → stays legacy, never told
    list.push(a, b);
    await nextTick();
    expect(log).toEqual(['setSinks:a,b', 'a:true']);
    expect(a.sinkRunning.value).toBe(true);

    // A spec change that keeps it running: no new notification.
    a.setSpec({ ...ARTNET, sync: false });
    await nextTick();
    expect(log.filter(l => l.startsWith('a:'))).toEqual(['a:true']);

    a.setSpec(null);
    await nextTick();
    expect(log.at(-1)).toBe('a:false');
    expect(a.sinkRunning.value).toBe(false);

    // Removed while running: not told (it is gone).
    a.setSpec(ARTNET);
    await nextTick();
    const n = log.length;
    list.splice(0, 1);
    await nextTick();
    expect(log.slice(n)).toEqual(['setSinks:b']);
    router.stop();
  });

  it('maps events to the connector; ignores unknown connectors; forgets state of removed sinks', async () => {
    const { list, router } = setup();
    const a = new TestConnector('a');
    a.status.value = 'connected';
    a.setSpec(DMX('a#1', [1]));
    list.push(a);
    await nextTick();

    router.handleEvent({ type: 'sink.error', connectorId: 'a', message: 'port gone', fatal: true, at: 1 });
    expect(a.status.value).toBe('error');
    router.handleEvent({ type: 'sink.error', connectorId: 'nope', message: 'x', fatal: true, at: 0 });

    // Removing the sink forgets its state: a later send is no "recovery".
    a.setSpec(null);
    await nextTick();
    a.setSpec(DMX('a#2', [1]));
    await nextTick();
    router.handleEvent({ type: 'sink.stats', connectorId: 'a', fps: 44, drops: 0, lastSendAt: 2000 });
    expect(a.status.value).toBe('error');
    expect(a.logs.some(l => l.text.includes('sending again'))).toBe(false);
    router.stop();
  });
});

describe('applySinkEvent', () => {
  it('fatal error → error status + log; a later send restores connected', () => {
    const c = new TestConnector('a');
    c.status.value = 'connected';
    const state = createSinkEventState();
    applySinkEvent(c, { type: 'sink.error', connectorId: 'a', message: 'port gone', fatal: true, at: 5 }, state, 5);
    expect([c.status.value, c.errorMessage.value]).toEqual(['error', 'port gone']);
    expect(c.logs.at(-1)).toEqual({ ts: 5, text: '[sink] stopped: port gone' });

    // Stats without a new send keep the error.
    applySinkEvent(c, { type: 'sink.stats', connectorId: 'a', fps: 0, drops: 10, lastSendAt: 0 }, state, 1000);
    expect(c.status.value).toBe('error');
    applySinkEvent(c, { type: 'sink.stats', connectorId: 'a', fps: 44, drops: 0, lastSendAt: 2000 }, state, 2000);
    expect([c.status.value, c.errorMessage.value]).toEqual(['connected', null]);
    expect(c.logs.at(-1)?.text).toBe('[sink] sending again');
  });

  it('non-fatal errors only log, throttled per message', () => {
    const c = new TestConnector('a');
    c.status.value = 'connected';
    const state = createSinkEventState();
    const err = (message: string, at: number) => applySinkEvent(c, { type: 'sink.error', connectorId: 'a', message, fatal: false, at }, state, at);
    err('backpressure', 0);
    err('backpressure', 100);
    err('route refused', 200);
    err('backpressure', SINK_ERROR_LOG_INTERVAL_MS + 300);
    expect(c.status.value).toBe('connected');
    expect(c.logs.map(l => l.text)).toEqual(['[sink] backpressure', '[sink] route refused', '[sink] backpressure']);
  });

  it('never overrides a status the connector set itself', () => {
    const c = new TestConnector('a');
    c.status.value = 'connecting';
    c.errorMessage.value = 'Node offline';
    const state = createSinkEventState();
    applySinkEvent(c, { type: 'sink.stats', connectorId: 'a', fps: 44, drops: 0, lastSendAt: 10 }, state, 10);
    expect([c.status.value, c.errorMessage.value]).toEqual(['connecting', 'Node offline']);
  });

  it('keeps the log bounded', () => {
    const c = new TestConnector('a');
    const state = createSinkEventState();
    for (let i = 0; i < 600; i++) applySinkEvent(c, { type: 'sink.error', connectorId: 'a', message: `e${i}`, fatal: false, at: i }, state, i);
    expect(c.logs).toHaveLength(500);
    expect(c.logs[0]?.text).toBe('[sink] e100');
  });
});


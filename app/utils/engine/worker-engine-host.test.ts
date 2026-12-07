/**
 * Web engine host (ADR 0005 D4, P3): previews acknowledged after their
 * consumers ran, sink events and heartbeats, sinks forwarded to the worker
 * and replayed after a respawn, sink-socket relays closed on a respawn,
 * packets replayed as full packets + delta log (ABI 12).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OutputSinkSpec } from '@pixelmapper/extension-api';

/** Stubbed engine workers (the real one needs the WASM build). */
const workers: FakeWorker[] = [];

class FakeWorker {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  posted: Array<Record<string, unknown>> = [];
  constructor() { workers.push(this); }
  postMessage(m: Record<string, unknown>) { this.posted.push(m); }
  terminate() {}
  /** Delivers a worker message to the host. */
  emit(data: unknown) { this.onmessage?.({ data } as MessageEvent); }
  /** Messages of one type sent to the worker. */
  sent(type: string) { return this.posted.filter(m => m.type === type); }
}

const CLOCK = { beatTime: 1, baseBeat: 1, speedTimeMs: 500, speed: 1 };
const SPEC: OutputSinkSpec = { kind: 'serial-esp', encoding: 'esp-dmx', portToken: 'c1#1', universes: [1] };

beforeEach(() => {
  vi.resetModules();
  workers.length = 0;
  vi.stubGlobal('Worker', FakeWorker);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function createHost() {
  const { WorkerEngineHost } = await import('./worker-engine-host');
  return new WorkerEngineHost();
}

describe('WorkerEngineHost output paths', () => {
  it('forwards sink events and treats any worker message as a heartbeat', async () => {
    const host = await createHost();
    const events: string[] = [];
    host.onEvent(e => events.push(e.type));
    workers[0]!.emit({ type: 'heartbeat' });
    workers[0]!.emit({ type: 'sink.stats', connectorId: 'c1', fps: 44, drops: 0, lastSendAt: 1 });
    workers[0]!.emit({ type: 'sink.error', connectorId: 'c1', message: 'x', fatal: false, at: 1 });
    expect(events).toEqual(['sink.stats', 'sink.error']);
  });

  it('runs artnet (websocket bridge) and ws-frames sinks, not serial or the in-process bridge', async () => {
    const host = await createHost();
    expect(host.supportsSink({ kind: 'artnet', bridge: { transport: 'websocket', url: 'ws://b' }, routes: [], sync: true })).toBe(true);
    expect(host.supportsSink({ kind: 'artnet', bridge: { transport: 'in-process' }, routes: [], sync: true })).toBe(false);
    expect(host.supportsSink({ kind: 'ws-frames', url: 'ws://n', encoding: 'esp-pixels', slots: [] })).toBe(true);
    expect(host.supportsSink(SPEC)).toBe(false);
  });

  it('reports open sink sockets closed on a respawn', async () => {
    const host = await createHost();
    const closes: number[] = [];
    const socket = host.openSinkSocket('ws://b', { onOpen() {}, onMessage() {}, onClose: code => closes.push(code) });
    expect(socket).not.toBeNull();
    expect(workers[0]!.sent('socket.open')).toHaveLength(1);
    host.respawn();
    await Promise.resolve();
    expect(closes).toEqual([1006]);
    expect(socket!.isOpen).toBe(false);
  });

  it('hands the previous preview buffer back with the ack (never the one consumers hold), also across a respawn', async () => {
    const host = await createHost();
    const seen: Uint8Array[] = [];
    host.onPreview(p => seen.push(p.dmx));
    const a = new Uint8Array(512).fill(1);
    const b = new Uint8Array(512).fill(2);
    workers[0]!.emit({ type: 'preview', dmx: a, elapsedMs: 0, clock: CLOCK });
    // First preview: nothing to hand back yet.
    expect(workers[0]!.sent('preview-ack')[0]!.buffer).toBeUndefined();
    workers[0]!.emit({ type: 'preview', dmx: b, elapsedMs: 16, clock: CLOCK });
    const acks = workers[0]!.sent('preview-ack');
    expect(acks[1]!.buffer).toBe(a.buffer);
    // The latest frame stays with its consumers (not handed back).
    expect(seen.at(-1)).toBe(b);
    expect(b[0]).toBe(2);
    // A respawned worker gets the held buffer with its first ack (its pool checks the length).
    host.respawn();
    await Promise.resolve();
    const c = new Uint8Array(1024);
    workers[1]!.emit({ type: 'preview', dmx: c, elapsedMs: 0, clock: CLOCK });
    expect(workers[1]!.sent('preview-ack')[0]!.buffer).toBe(b.buffer);
  });

  it('acks a preview after its consumers ran, also when one throws', async () => {
    const host = await createHost();
    const order: string[] = [];
    vi.spyOn(console, 'error').mockImplementation(() => {});
    host.onPreview(() => { order.push(`consumer, acks so far: ${workers[0]!.sent('preview-ack').length}`); throw new Error('boom'); });
    host.onPreview(p => order.push(`second ${p.elapsedMs} beat ${p.clock.beatTime}`));
    workers[0]!.emit({ type: 'preview', dmx: new Uint8Array(512), elapsedMs: 32, clock: CLOCK });
    expect(order).toEqual(['consumer, acks so far: 0', 'second 32 beat 1']);
    expect(workers[0]!.sent('preview-ack')).toHaveLength(1);
  });

  it('forwards sinks and replays them (and other state) to a respawned worker', async () => {
    const host = await createHost();
    const respawned: string[][] = [];
    host.onEvent(e => { if (e.type === 'engine.respawned') respawned.push(e.suspended); });
    host.isTrustedPlugin = h => h === 'builtin';
    host.loadPlugin('builtin', new Uint8Array([1]));
    host.loadPlugin('generated', new Uint8Array([2]));
    host.setSinks([{ connectorId: 'c1', spec: SPEC }]);
    expect(workers[0]!.sent('sinks')).toEqual([{ type: 'sinks', sinks: [{ connectorId: 'c1', spec: SPEC }] }]);

    host.respawn();
    expect(workers).toHaveLength(2);
    expect(workers[1]!.sent('sinks')).toEqual([{ type: 'sinks', sinks: [{ connectorId: 'c1', spec: SPEC }] }]);
    expect(workers[1]!.sent('plugins-suspend')).toEqual([{ type: 'plugins-suspend', hashes: ['generated'] }]);
    expect(respawned).toEqual([['generated']]);
  });

  it('replays full packets in first-dispatch order, then the deltas in arrival order (ABI 12)', async () => {
    const host = await createHost();
    const p = (b: number) => new Uint8Array([b]);
    const respawn = () => host.respawn();
    host.dispatch(0x14, p(1)); // layout
    host.dispatch(0x15, p(2)); // channels
    host.dispatch(0x1b, p(3)); // channel delta
    host.dispatch(0x1c, p(4)); // layout delta
    host.dispatch(0x18, p(5)); // intensity map
    host.dispatch(0x1d, p(6)); // factors
    host.dispatch(0x1b, p(7)); // second channel delta (never coalesced)
    host.dispatch(0x1d, p(8)); // factors again (full: replaces 6 in place)
    // Every delta reaches the live worker.
    expect(workers[0]!.sent('dispatch').map(m => m.packetType)).toEqual([0x14, 0x15, 0x1b, 0x1c, 0x18, 0x1d, 0x1b, 0x1d]);

    /** (type, first byte) of every replayed dispatch. */
    const replayed = (w: FakeWorker) => w.sent('dispatch').map(m => [m.packetType, new Uint8Array(m.data as ArrayBuffer)[0]]);
    respawn();
    expect(replayed(workers[1]!)).toEqual([[0x14, 1], [0x15, 2], [0x18, 5], [0x1d, 8], [0x1b, 3], [0x1c, 4], [0x1b, 7]]);

    // A full layout drops the layout deltas, a full channels packet the channel deltas.
    host.dispatch(0x14, p(9));
    respawn();
    expect(replayed(workers[2]!)).toEqual([[0x14, 9], [0x15, 2], [0x18, 5], [0x1d, 8], [0x1b, 3], [0x1b, 7]]);
    host.dispatch(0x1c, p(10));
    host.dispatch(0x15, p(11));
    respawn();
    expect(replayed(workers[3]!)).toEqual([[0x14, 9], [0x15, 11], [0x18, 5], [0x1d, 8], [0x1c, 10]]);

    // Reset forgets everything.
    host.reset();
    respawn();
    expect(replayed(workers[4]!)).toEqual([]);
  });

  it('reports failures as engine.failed events, the first fatal one only', async () => {
    const host = await createHost();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const kinds: string[] = [];
    host.onEvent(e => { if (e.type === 'engine.failed') kinds.push(`${e.failure.kind}:${e.failure.fatal}`); });
    workers[0]!.emit({ type: 'engine-error', failure: { kind: 'abi', message: 'x', fatal: true } });
    workers[0]!.onerror?.({ message: '' } as ErrorEvent);
    workers[0]!.emit({ type: 'engine-error', failure: { kind: 'dispatch', message: 'y', fatal: false } });
    expect(kinds).toEqual(['abi:true', 'dispatch:false']);
  });

  it('terminates the old worker before creating the new one and ignores its late messages', async () => {
    const host = await createHost();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const order: string[] = [];
    workers[0]!.terminate = () => { order.push(`terminate, workers: ${workers.length}`); };
    const old = workers[0]!;
    host.respawn();
    expect(order).toEqual(['terminate, workers: 1']);
    expect(old.onmessage).toBeNull();
  });

  it('does not keep canvas scene payloads for the replay (the editor re-sends them)', async () => {
    const host = await createHost();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    host.canvas.post('canvas.sync_scene', { payload: new Uint8Array(8) });
    host.canvas.post('canvas.set_camera', { cameraX: 1, cameraY: 2, cameraScale: 3 });
    expect(workers[0]!.sent('canvas.sync_scene')).toHaveLength(1);
    host.respawn();
    host.canvas.init({} as OffscreenCanvas);
    expect(workers[1]!.sent('canvas.init')).toHaveLength(1);
    expect(workers[1]!.sent('canvas.set_camera')).toHaveLength(1);
    expect(workers[1]!.sent('canvas.sync_scene')).toHaveLength(0);
  });
});

describe('WorkerEngineHost watchdog', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('lets an announced long task (busy … idle) run without a respawn, but catches silence after it', async () => {
    const host = await createHost();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const w = workers[0]!;
    w.emit({ type: 'ready' });
    w.emit({ type: 'busy' });
    // A canvas draw blocked on the GPU process for 20 s.
    vi.advanceTimersByTime(20_000);
    expect(workers).toHaveLength(1);
    w.emit({ type: 'idle' });
    // Silence in a render tick (plugin code) is a stall after ~1 s.
    vi.advanceTimersByTime(1_500);
    expect(workers).toHaveLength(2);
    void host;
  });

  it('ends a stall loop with the fatal engine.failed instead of respawning forever', async () => {
    const { MAX_RESPAWNS } = await import('./worker-engine-host');
    const host = await createHost();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failures: string[] = [];
    host.onEvent(e => { if (e.type === 'engine.failed') failures.push(`${e.failure.kind}:${e.failure.fatal}`); });
    // Every worker says hello once, then stalls (e.g. its replay alone is too long).
    for (let i = 0; i < MAX_RESPAWNS; i++) {
      workers[workers.length - 1]!.emit({ type: 'ready' });
      vi.advanceTimersByTime(1_500);
    }
    expect(workers).toHaveLength(MAX_RESPAWNS + 1);
    expect(failures).toEqual([]);
    const last = workers[workers.length - 1]!;
    let terminated = false;
    last.terminate = () => { terminated = true; };
    last.emit({ type: 'ready' });
    vi.advanceTimersByTime(1_500);
    // No new worker; the stalled one is terminated; the fatal failure is reported once.
    expect(workers).toHaveLength(MAX_RESPAWNS + 1);
    expect(terminated).toBe(true);
    expect(failures).toEqual(['render:true']);
    vi.advanceTimersByTime(10_000);
    expect(workers).toHaveLength(MAX_RESPAWNS + 1);
    void host;
  });

  it('allows new respawns once the earlier ones left the window', async () => {
    const { MAX_RESPAWNS, RESPAWN_WINDOW_MS } = await import('./worker-engine-host');
    await createHost();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (let i = 0; i < MAX_RESPAWNS + 2; i++) {
      workers[workers.length - 1]!.emit({ type: 'ready' });
      vi.advanceTimersByTime(1_500);
      // A healthy minute between the stalls.
      vi.advanceTimersByTime(RESPAWN_WINDOW_MS);
    }
    expect(workers).toHaveLength(MAX_RESPAWNS + 3);
  });
});

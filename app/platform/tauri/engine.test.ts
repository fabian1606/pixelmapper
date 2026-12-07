/**
 * Native engine host of the desktop app over mocked `invoke` / `Channel`:
 * start-up (reset + clean state), ABI handshake, command encoding and
 * order, previews (decode, acks), events, sink filtering,
 * plugins, canvas worker and unload.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OutputSinkSpec } from '@pixelmapper/extension-api';
import { ENGINE_ABI_VERSION } from '../../utils/engine/engine-abi';
import type { EngineEvent, EnginePreview } from '../../utils/engine/engine-host';
import { encodePreview } from './engine-preview';
import type { CanvasWorkerLike } from './engine-canvas';

const invoke = vi.fn();

/** Stand-in for Tauri's `Channel`: tests push messages via `onmessage`. */
class FakeChannel<T> {
  onmessage: (data: T) => void = () => {};
}

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invoke(...args),
  Channel: FakeChannel,
}));

const { TauriEngineHost } = await import('./engine');

const NOW = 1_700_000_000_000;
const CLOCK = { beatTime: 1, baseBeat: 0.5, speedTimeMs: 100, speed: 1 };

/** Fake canvas worker: records messages, can answer. */
class FakeWorker implements CanvasWorkerLike {
  messages: Record<string, unknown>[] = [];
  terminated = false;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  postMessage(message: unknown): void { this.messages.push(message as Record<string, unknown>); }
  terminate(): void { this.terminated = true; }
  reply(data: unknown): void { this.onmessage?.({ data } as MessageEvent); }
}

/** Lets the command lane and pending promises settle. */
const flush = () => new Promise(r => setTimeout(r, 0));

/** Commands sent so far (name + args + options). */
const sent = () => invoke.mock.calls.map(c => c[0] as string);

/** A host with a fake canvas worker factory and a captured unload hook. */
function createHost(abiVersion = ENGINE_ABI_VERSION) {
  invoke.mockImplementation(async (cmd: string) => {
    if (cmd === 'engine_subscribe') return { abiVersion, framePeriodMs: 16, previewMinIntervalMs: 10, previewMaxInFlight: 2 };
    return null;
  });
  const workers: FakeWorker[] = [];
  let unload: (() => void) | null = null;
  const host = new TauriEngineHost({
    spawnCanvasWorker: () => { const w = new FakeWorker(); workers.push(w); return w; },
    onUnload: (cb) => { unload = cb; },
    now: () => NOW,
  });
  const events: EngineEvent[] = [];
  host.onEvent(e => events.push(e));
  // The subscription is the first command, sent synchronously.
  const subscribed = invoke.mock.calls.find(c => c[0] === 'engine_subscribe')![1].onMessage as FakeChannel<unknown>;
  const channel = () => subscribed;
  return { host, workers, events, channel, unload: () => unload?.() };
}

beforeEach(() => {
  invoke.mockReset();
});

describe('TauriEngineHost', () => {
  it('subscribes, then resets the engine to a fresh state, one command at a time', async () => {
    const { host } = createHost();
    // Only the subscription is in flight before it settled.
    expect(sent()).toEqual(['engine_subscribe']);
    await host.ready;
    await flush();
    expect(invoke.mock.calls).toEqual([
      ['engine_subscribe', { onMessage: expect.any(FakeChannel) }],
      ['engine_reset', undefined],
      ['engine_set_bpm', { bpm: 120 }],
      ['engine_set_epoch', { epoch: NOW }],
      ['engine_set_speed', { speed: 1 }],
      ['engine_suspend_plugins', { hashes: [] }],
      ['engine_request_signatures', new Uint8Array(0), { headers: { 'x-generation': '0' } }],
      ['engine_set_sinks', { sinks: [] }],
    ]);
  });

  it('reports an ABI mismatch as a fatal failure and sends nothing else', async () => {
    const { host, events } = createHost(ENGINE_ABI_VERSION - 1);
    let ready = false;
    void host.ready.then(() => { ready = true; });
    await flush();
    host.dispatch(0x14, new Uint8Array([1]));
    await flush();
    expect(ready).toBe(false);
    expect(sent()).toEqual(['engine_subscribe']);
    expect(events).toEqual([{
      type: 'engine.failed',
      failure: { kind: 'abi', fatal: true, message: expect.stringContaining(`native engine ABI ${ENGINE_ABI_VERSION - 1}, app expects ${ENGINE_ABI_VERSION}`) },
    }]);
  });

  it('reports a failed subscription (no native engine) as a fatal load failure', async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'engine_subscribe') throw new Error('command engine_subscribe not found');
    });
    const host = new TauriEngineHost({ spawnCanvasWorker: () => new FakeWorker(), onUnload: () => {} });
    const events: EngineEvent[] = [];
    host.onEvent(e => events.push(e));
    await flush();
    expect(events).toEqual([{ type: 'engine.failed', failure: expect.objectContaining({ kind: 'load', fatal: true }) }]);
    expect(sent()).toEqual(['engine_subscribe']);
  });

  it('encodes packets, plugins, clock and signatures', async () => {
    const { host } = createHost();
    await host.ready;
    await flush();
    invoke.mockClear();
    const layout = new Uint8Array([9, 9, 1, 2, 3]).subarray(2);
    host.dispatch(0x19, layout);
    host.syncModifiers(new Uint8Array([4]), ['sha256:a', 'sha256:b']);
    host.syncEffects(new Uint8Array([5]));
    host.setBpm(128);
    host.setSpeed(0.5);
    host.setEpoch(42);
    host.alignBeat(77);
    host.requestSignatures(new Uint32Array([3, 1, 4, 2]), 7);
    host.reset();
    await flush();
    expect(invoke.mock.calls).toEqual([
      ['engine_dispatch', new Uint8Array([1, 2, 3]), { headers: { 'x-packet-type': '25' } }],
      ['engine_sync_modifiers', new Uint8Array([4]), { headers: { 'x-plugins': '["sha256:a","sha256:b"]' } }],
      ['engine_sync_effects', new Uint8Array([5]), { headers: {} }],
      ['engine_set_bpm', { bpm: 128 }],
      ['engine_set_speed', { speed: 0.5 }],
      ['engine_set_epoch', { epoch: 42 }],
      ['engine_align_beat', { tapMs: 77 }],
      ['engine_request_signatures', new Uint8Array([3, 0, 0, 0, 1, 0, 0, 0, 4, 0, 0, 0, 2, 0, 0, 0]), { headers: { 'x-generation': '7' } }],
      ['engine_reset', undefined],
    ]);
  });

  it('keeps command order and coalesces only directly repeated state commands', async () => {
    const { host } = createHost();
    await host.ready;
    await flush();
    invoke.mockClear();
    let release!: () => void;
    invoke.mockImplementationOnce(() => new Promise<void>((r) => { release = r; }));
    host.dispatch(0x19, new Uint8Array([1])); // in flight
    host.dispatch(0x19, new Uint8Array([2])); // replaced by the next one
    host.dispatch(0x19, new Uint8Array([3]));
    host.reset();
    host.dispatch(0x19, new Uint8Array([4])); // after the reset: kept
    expect(sent()).toEqual(['engine_dispatch']);
    release();
    await flush();
    expect(invoke.mock.calls.map(c => [c[0], c[1] instanceof Uint8Array ? [...c[1]] : c[1]])).toEqual([
      ['engine_dispatch', [1]],
      ['engine_dispatch', [3]],
      ['engine_reset', undefined],
      ['engine_dispatch', [4]],
    ]);
  });

  it('never coalesces delta packets (0x1B, 0x1C)', async () => {
    const { host } = createHost();
    await host.ready;
    await flush();
    invoke.mockClear();
    let release!: () => void;
    invoke.mockImplementationOnce(() => new Promise<void>((r) => { release = r; }));
    host.dispatch(0x19, new Uint8Array([0])); // in flight
    host.dispatch(0x1c, new Uint8Array([1]));
    host.dispatch(0x1c, new Uint8Array([2]));
    host.dispatch(0x1b, new Uint8Array([3]));
    host.dispatch(0x1b, new Uint8Array([4]));
    host.dispatch(0x1d, new Uint8Array([5])); // factors: a full replacement
    host.dispatch(0x1d, new Uint8Array([6]));
    release();
    await flush();
    expect(invoke.mock.calls.map(c => [...(c[1] as Uint8Array)])).toEqual([[0], [1], [2], [3], [4], [6]]);
  });

  it('copies payloads when queued', async () => {
    const { host } = createHost();
    const packet = new Uint8Array([1, 2]);
    host.dispatch(0x14, packet); // queued behind the start-up commands
    packet[0] = 99;
    await host.ready;
    await flush();
    const call = invoke.mock.calls.find(c => c[0] === 'engine_dispatch')!;
    expect([...call[1]]).toEqual([1, 2]);
  });

  it('decodes previews and acks after the consumers ran', async () => {
    const { host, channel } = createHost();
    await host.ready;
    const previews: EnginePreview[] = [];
    host.onPreview((p) => {
      previews.push(p);
      expect(invoke).not.toHaveBeenCalledWith('engine_preview_ack', expect.anything());
    });
    invoke.mockClear();
    channel().onmessage(encodePreview({ seq: 7, elapsedMs: 16, wallMs: NOW, clock: CLOCK, dmx: new Uint8Array([1, 2, 3]), signatures: { generation: 4, values: [0.5, 0.25, 1] } }));
    expect([...previews[0]!.dmx]).toEqual([1, 2, 3]);
    expect(previews[0]!.elapsedMs).toBe(16);
    expect(previews[0]!.clock).toEqual(CLOCK);
    expect(previews[0]!.signatures).toEqual({ generation: 4, values: new Float32Array([0.5, 0.25, 1]) });
    expect(invoke).toHaveBeenCalledWith('engine_preview_ack', { seq: 7 });
  });

  it('acks a preview even when a consumer throws, and skips malformed ones', async () => {
    const { host, channel } = createHost();
    await host.ready;
    host.onPreview(() => { throw new Error('consumer bug'); });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    invoke.mockClear();
    channel().onmessage(encodePreview({ seq: 2, elapsedMs: 0, wallMs: 0, clock: CLOCK, dmx: new Uint8Array(4) }));
    channel().onmessage(new ArrayBuffer(8));
    expect(invoke.mock.calls).toEqual([['engine_preview_ack', { seq: 2 }]]);
    err.mockRestore();
    warn.mockRestore();
  });

  it('forwards engine events; fatal engine failures are reported once', async () => {
    const { host, channel, events } = createHost();
    await host.ready;
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const input: EngineEvent[] = [
      { type: 'plugin-error', instance: -1, hash: 'sha256:x', message: 'compile failed', reason: 'trap' },
      { type: 'plugin-log', hash: 'sha256:x', message: 'hi' },
      { type: 'sink.stats', connectorId: 'c1', fps: 62, drops: 0, lastSendAt: NOW },
      { type: 'sink.error', connectorId: 'c1', message: 'unreachable', fatal: false, at: NOW },
      { type: 'engine.failed', failure: { kind: 'render', message: 'panic', fatal: false } },
      { type: 'engine.failed', failure: { kind: 'render', message: 'dead', fatal: true } },
      { type: 'engine.failed', failure: { kind: 'render', message: 'dead again', fatal: true } },
    ];
    for (const e of input) channel().onmessage(e);
    expect(events).toEqual(input.slice(0, 6));
    err.mockRestore();
  });

  it('restarts the canvas worker when the engine respawned', async () => {
    const { host, channel, events, workers } = createHost();
    await host.ready;
    host.canvas.init({} as OffscreenCanvas);
    channel().onmessage({ type: 'engine.respawned', suspended: [] });
    expect(workers[0]!.terminated).toBe(true);
    expect(events).toEqual([{ type: 'engine.respawned', suspended: [] }]);
    host.canvas.init({} as OffscreenCanvas);
    expect(workers).toHaveLength(2);
  });

  it('hands only natively supported sinks to the engine', async () => {
    const { host } = createHost();
    await host.ready;
    await flush();
    invoke.mockClear();
    const native: OutputSinkSpec = { kind: 'artnet', bridge: { transport: 'in-process' }, routes: [{ universe: 1, target: { ip: '10.0.0.5', portAddress: 0 } }], sync: true };
    const ws: OutputSinkSpec = { kind: 'artnet', bridge: { transport: 'websocket', url: 'ws://localhost:9000' }, routes: [], sync: true };
    const webSerial: OutputSinkSpec = { kind: 'serial-esp', encoding: 'esp-dmx', portToken: 'esp#1', universes: [1] };
    const serial: OutputSinkSpec = { kind: 'serial-esp', encoding: 'esp-dmx', portToken: 'native-serial:3', universes: [1] };
    const frames: OutputSinkSpec = { kind: 'ws-frames', url: 'ws://10.0.0.9/ws', encoding: 'esp-pixels', slots: [] };
    expect([native, ws, webSerial, serial, frames].map(s => host.supportsSink(s))).toEqual([true, false, false, true, false]);
    host.setSinks([native, ws, webSerial, serial, frames].map((spec, i) => ({ connectorId: `c${i}`, spec })));
    await flush();
    expect(invoke.mock.calls).toEqual([['engine_set_sinks', { sinks: [{ connectorId: 'c0', spec: native }, { connectorId: 'c3', spec: serial }] }]]);
  });

  it('loads each plugin once, off the lane, and unloads after the load', async () => {
    const { host } = createHost();
    await host.ready;
    await flush();
    invoke.mockClear();
    host.loadPlugin('sha256:p', new Uint8Array([0, 97, 115, 109]));
    host.loadPlugin('sha256:p', new Uint8Array([0]));
    expect(host.hasPlugin('sha256:p')).toBe(true);
    expect(invoke.mock.calls).toEqual([['engine_load_plugin', new Uint8Array([0, 97, 115, 109]), { headers: { 'x-plugin-hash': 'sha256:p' } }]]);
    host.unloadPlugin('sha256:p');
    expect(host.hasPlugin('sha256:p')).toBe(false);
    await flush();
    expect(sent()).toEqual(['engine_load_plugin', 'engine_unload_plugin']);
    expect(invoke).toHaveBeenLastCalledWith('engine_unload_plugin', { hash: 'sha256:p' });
  });

  it('feeds the canvas worker from previews and captures through it', async () => {
    const { host, channel, workers } = createHost();
    await host.ready;
    const frame = () => channel().onmessage(encodePreview({ seq: 1, elapsedMs: 32, wallMs: 0, clock: CLOCK, dmx: new Uint8Array([5]) }));
    frame();
    expect(workers).toHaveLength(0); // no canvas → no worker
    host.canvas.post('canvas.set_camera', { cameraX: 1, cameraY: 2, cameraScale: 3 });
    host.canvas.init({} as OffscreenCanvas);
    const w = workers[0]!;
    expect(w.messages.map(m => m.type)).toEqual(['canvas.init', 'canvas.set_camera']);
    frame();
    const drawn = w.messages.at(-1)!;
    expect(drawn.type).toBe('frame');
    expect(drawn.elapsedMs).toBe(32);
    expect([...new Uint8Array(drawn.dmx as ArrayBuffer)]).toEqual([5]);

    const shot = host.canvas.capture(1000);
    const req = w.messages.at(-1)!;
    expect(req.type).toBe('canvas.capture');
    w.reply({ type: 'canvas.captured', requestId: req.requestId, png: new Uint8Array([137, 80]).buffer });
    expect((await shot).type).toBe('image/png');
  });

  it('reuses the frame buffers the canvas worker hands back; previews keep their own recycled buffers', async () => {
    const { host, channel, workers } = createHost();
    await host.ready;
    const seen: Uint8Array[] = [];
    host.onPreview(p => seen.push(p.dmx));
    host.canvas.init({} as OffscreenCanvas);
    const w = workers[0]!;
    const frame = (v: number) => channel().onmessage(encodePreview({ seq: v, elapsedMs: 0, wallMs: 0, clock: CLOCK, dmx: new Uint8Array(8).fill(v) }));
    frame(1);
    const first = w.messages.at(-1)!.dmx as ArrayBuffer;
    // The worker hands the drawn frame's buffer back: the next frame is copied into it.
    w.reply({ type: 'frame.buffer', buffer: first });
    frame(2);
    expect(w.messages.at(-1)!.dmx).toBe(first);
    expect([...new Uint8Array(first)]).toEqual([2, 2, 2, 2, 2, 2, 2, 2]);
    // Previews: two buffers in turn, the latest intact after the next one.
    frame(3);
    expect(seen[2]!.buffer).toBe(seen[0]!.buffer);
    expect([...seen[1]!]).toEqual([2, 2, 2, 2, 2, 2, 2, 2]);
    expect([...seen[2]!]).toEqual([3, 3, 3, 3, 3, 3, 3, 3]);
  });

  it('unsubscribes on page unload and then ignores the channel', async () => {
    const { host, channel, unload } = createHost();
    await host.ready;
    const previews: EnginePreview[] = [];
    host.onPreview(p => previews.push(p));
    unload();
    expect(invoke).toHaveBeenLastCalledWith('engine_unsubscribe');
    channel().onmessage(encodePreview({ seq: 1, elapsedMs: 0, wallMs: 0, clock: CLOCK, dmx: new Uint8Array(1) }));
    expect(previews).toHaveLength(0);
  });
});

// @vitest-environment node
/**
 * Golden vectors for the native `serial-esp` sink (ADR 0005 D9, P6).
 *
 * The desktop engine encodes ESP serial output in Rust
 * (`src-tauri/src/engine/sinks/esp_protocol.rs`). These vectors pin it to
 * the TypeScript side: single packets come from `protocol.ts`, the frame
 * streams from the real connectors on their legacy path (`sendFrame` driven
 * like `connections-store.sendFrame`, `onEngineState` for the ESP-NOW
 * bridge), captured at the serial port. `cargo test` replays the same
 * inputs and must produce the same bytes.
 *
 * Regenerate after an intended protocol change:
 *   PM_WRITE_ESP_VECTORS=1 bunx vitest run extensions/connector-esp/sink-vectors.test.ts
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { Platform, SerialApi, SerialPortHandle } from '@pixelmapper/extension-api';
import { installSharedGlobals } from '~/utils/extensions/shared-globals';
import { resetRegistry } from '~/utils/extensions/registry';
import { REPO_ROOT } from '~~/scripts/engine-packages';
import { colorCommand, dmxFrame, espUniverseMap, universeMap } from './protocol';
import { EspSerialConnector } from './serial-connector';
import { EspNowBridgeConnector } from './espnow-bridge-connector';

/** Shared with `cargo test` (`esp_protocol.rs`). */
const VECTORS_PATH = join(REPO_ROOT, 'src-tauri/src/engine/sinks/esp_vectors.json');

// ── Helpers ─────────────────────────────────────────

/** Lowercase hex of bytes. */
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

/** Deterministic DMX content: `len` bytes, varied per `seed`. */
function dmx(len: number, seed: number): Uint8Array {
  return Uint8Array.from({ length: len }, (_, i) => (i * 7 + seed * 31 + (i >> 8)) & 0xff);
}

/** Serial port that boots right away; every write lands in `writes`. */
function capturingSerial(boot: string, writes: Uint8Array[]): SerialApi {
  return {
    requestPort: async (): Promise<SerialPortHandle> => ({
      open: async (_opts, ev) => {
        setTimeout(() => ev.onData(new TextEncoder().encode(boot)), 0);
        return { write: async (d) => { writes.push(new Uint8Array(d)); }, close: async () => {} };
      },
    }),
  };
}

/** Installs a host whose serial port records writes. */
function installHost(boot: string, writes: Uint8Array[]) {
  const platform: Platform = { kind: 'web', serial: capturingSerial(boot, writes), midi: null, artnetBridge: null };
  installSharedGlobals({ platform });
}

/** `connections-store.sendFrame` for one connector (frozen copy of its loop). */
function legacySendFrame(c: EspSerialConnector, buf: Uint8Array) {
  const totalUniverses = Math.max(1, buf.length / 512);
  for (let i = 0; i < c.outputCount; i++) {
    const universe = c.outputMapping.value[i];
    if (!universe || universe < 1 || universe > totalUniverses) continue;
    const offset = (universe - 1) * 512;
    const slice = offset + 512 > buf.length ? new Uint8Array(512) : buf.subarray(offset, offset + 512);
    c.sendFrame(slice, universe);
  }
}

/** Concatenates and clears the captured writes. */
function drain(writes: Uint8Array[]): string {
  const out = writes.map(hex).join('');
  writes.length = 0;
  return out;
}

// ── Vector builders ─────────────────────────────────

/** Single packets straight from `protocol.ts`. */
function packetVectors() {
  return {
    dmxFrame: [
      { universe: 1, data: hex(dmx(512, 1)) },
      { universe: 7, data: hex(dmx(40, 2)) }, // short data: zero-padded to 512
      { universe: 255, data: hex(dmx(600, 3)) }, // highest addressable universe, data cut at 512
    ].map(v => ({ ...v, expected: hex(dmxFrame(v.universe, Buffer.from(v.data, 'hex'))) })),
    universeMap: [[], [1], [2, 5], [1, 2, 3, 4, 5, 6, 7, 8], [255, 1]]
      .map(universes => ({ universes, expected: hex(universeMap(universes)) })),
    colorCommand: [[0, 0, 0, 255], [255, 128, 1, 0], [12, 34, 56, 78]]
      .map(([r, g, b, d]) => ({ rgbd: [r, g, b, d], expected: hex(colorCommand(r!, g!, b!, d!)) })),
  };
}

/** `esp-dmx`: the serial DMX node's bytes per frame while the mapping changes. */
async function dmxStream() {
  const writes: Uint8Array[] = [];
  installHost('[boot] ok\n', writes);
  const c = EspSerialConnector.fromConfig('esp-1', { outputCount: 3, outputMapping: [2, 0, 1] });
  await c.connect();
  expect(c.status.value).toBe('connected');
  // Let the delayed version request go out, then start from a clean capture.
  await new Promise(r => setTimeout(r, 550));
  drain(writes);

  /** [mapping, DMX length] per frame. */
  const plan: [number[], number][] = [
    [[2, 0, 1], 1024], // first frame: universe map, then 2 and 1
    [[2, 0, 1], 1024], // same mapping: frames only
    [[2, 3, 1], 1024], // 3 is past the rendered frame: in the map, but no frame
    [[2, 3, 1], 1536], // now rendered
    [[1, 1, 0], 1536], // duplicates are sent twice
    [[0, 0, 0], 1536], // nothing mapped: nothing sent
    [[4, 0, 0], 1536], // only an unrendered universe: nothing sent (not even the map)
    [[1, 0, 0], 700], // incomplete last universe → universe 1 still complete
    [[2, 0, 0], 700], // 2 is past the (rounded down) universe count
  ];
  const steps = [];
  for (const [i, [mapping, len]] of plan.entries()) {
    mapping.forEach((u, o) => c.setOutputUniverse(o, u));
    const buf = dmx(len, 10 + i);
    legacySendFrame(c, buf);
    steps.push({ universes: c.getActiveUniverses(), dmx: hex(buf), expected: drain(writes) });
  }
  await c.disconnect();
  return steps;
}

/** `esp-color`: the ESP-NOW bridge's bytes per frame (dedup + heartbeat). */
async function colorStream() {
  const writes: Uint8Array[] = [];
  installHost('[boot] bridge\n', writes);
  const c = EspNowBridgeConnector.fromConfig('now-1', { fixtureId: 'fx' });
  // Fixed layout (R, G, B, dimmer), independent of a patched fixture.
  const channels = { r: 2, g: 3, b: 4, dimmer: 0 };
  (c as unknown as { resolveLayout: () => unknown }).resolveLayout = () => ({ r: channels.r, g: channels.g, b: channels.b, dim: channels.dimmer });
  await c.connect();
  expect(c.status.value).toBe('connected');
  await new Promise(r => setTimeout(r, 550));
  drain(writes);

  /** [elapsedMs, dmx bytes] per frame. */
  const plan: [number, number[]][] = [
    [0, [200, 0, 10, 20, 30]], // first frame: always sent
    [16, [200, 0, 10, 20, 30]], // unchanged: deduplicated
    [32, [200, 0, 11, 20, 30]], // red changed
    [500, [200, 0, 11, 20, 30]],
    [1031, [200, 0, 11, 20, 30]], // 999 ms after the last send: not yet
    [1032, [200, 0, 11, 20, 30]], // 1000 ms: heartbeat
    [1100, [0, 0, 11, 20]], // short buffer: blue (index 4) missing → 0
    [1116, [0, 0, 11, 20]],
    [3000, [9, 9, 9, 9, 9]], // changed and past the heartbeat
  ];
  const steps = plan.map(([elapsedMs, bytes]) => {
    c.onEngineState({ bpm: 120, elapsedMs, beatTime: 0, dmxBuffer: Uint8Array.from(bytes) });
    return { elapsedMs, dmx: hex(Uint8Array.from(bytes)), expected: drain(writes) };
  });
  await c.disconnect();
  return { channels, heartbeatMs: 1000, steps };
}

/** Dimmer missing: full brightness. */
async function colorNoDimmerStream() {
  const writes: Uint8Array[] = [];
  installHost('[boot] bridge\n', writes);
  const c = EspNowBridgeConnector.fromConfig('now-2', { fixtureId: 'fx' });
  const channels = { r: 0, g: 1, b: 2, dimmer: -1 };
  (c as unknown as { resolveLayout: () => unknown }).resolveLayout = () => ({ r: 0, g: 1, b: 2, dim: -1 });
  await c.connect();
  await new Promise(r => setTimeout(r, 550));
  drain(writes);
  const steps = [[0, [1, 2, 3]], [16, [1, 2, 4]]].map(([elapsedMs, bytes]) => {
    c.onEngineState({ bpm: 120, elapsedMs: elapsedMs as number, beatTime: 0, dmxBuffer: Uint8Array.from(bytes as number[]) });
    return { elapsedMs, dmx: hex(Uint8Array.from(bytes as number[])), expected: drain(writes) };
  });
  await c.disconnect();
  return { channels, heartbeatMs: 1000, steps };
}

// ── Test ────────────────────────────────────────────

beforeAll(() => {
  vi.stubGlobal('Worker', class { postMessage() {} terminate() {} onmessage = null; onerror = null; });
  // Firmware release checks fail fast (offline).
  vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline'); }));
});

beforeEach(() => {
  setActivePinia(createPinia());
  resetRegistry();
});

describe('serial-esp golden vectors (TS ↔ Rust)', () => {
  it('match the stored vectors replayed by cargo test', async () => {
    const vectors = {
      _comment: 'Generated by extensions/connector-esp/sink-vectors.test.ts from protocol.ts and the ESP connectors\' legacy path; replayed by src-tauri/src/engine/sinks/esp_protocol.rs (cargo test). Bytes are lowercase hex.',
      packets: packetVectors(),
      espDmx: await dmxStream(),
      espColor: [await colorStream(), await colorNoDimmerStream()],
    };
    if (process.env.PM_WRITE_ESP_VECTORS === '1') {
      writeFileSync(VECTORS_PATH, `${JSON.stringify(vectors, null, 2)}\n`);
    }
    expect(existsSync(VECTORS_PATH), 'run with PM_WRITE_ESP_VECTORS=1 once').toBe(true);
    expect(JSON.parse(readFileSync(VECTORS_PATH, 'utf8'))).toEqual(vectors);
  }, 20_000);

  // Mirrors `universes_above_255_are_skipped_not_wrapped` in esp_protocol.rs
  // (same inputs; kept out of the vectors file, which would need 150 kB of DMX).
  it('skips universes above 255 instead of wrapping them (logged once)', async () => {
    const writes: Uint8Array[] = [];
    installHost('[boot] ok\n', writes);
    const c = EspSerialConnector.fromConfig('esp-big', { outputCount: 3, outputMapping: [256, 1, 257] });
    await c.connect();
    await new Promise(r => setTimeout(r, 550));
    drain(writes);
    const buf = new Uint8Array(300 * 512).fill(7);
    legacySendFrame(c, buf);
    legacySendFrame(c, buf);
    const one = hex(dmxFrame(1, buf.subarray(0, 512)));
    expect(drain(writes)).toBe(hex(universeMap([1])) + one + one);
    expect(c.logs.filter(l => l.text.includes('not sent'))).toHaveLength(2);
    expect(espUniverseMap([256, 1, 0, 257, 255])).toEqual([1, 255]);
    expect(espUniverseMap(Array.from({ length: 300 }, () => 1))).toHaveLength(255);
    expect(() => dmxFrame(256, buf)).toThrow(RangeError);
    expect(() => universeMap([256])).toThrow(RangeError);
    await c.disconnect();
  }, 20_000);
});

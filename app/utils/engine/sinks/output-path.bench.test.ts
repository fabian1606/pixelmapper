// @vitest-environment node
/**
 * Opt-in benchmark of the web output path at 1,000,000 channels
 * (1,960 universes, one Art-Net route per universe):
 *
 * - `ArtNetDriver.frame` (frame-set encode + hand-over) per tick, and how
 *   many fresh frame-set buffers it allocates;
 * - the route table rebuild for 1,960 routes (`setSinks`);
 * - `WsFramesDriver.frame` for a 170-slot strip node;
 * - the preview copies: one 1 MB `slice` (worker preview) and the desktop
 *   preview decode (`decodePreview`).
 *
 * Run: `PM_BENCH_OUTPUT=1 bunx vitest run app/utils/engine/sinks/output-path.bench.test.ts`
 * (prints p50 / p99 per step; no assertions on time, it only must not throw).
 */
import { describe, expect, it } from 'vitest';
import type { ArtNetSinkRoute, WsFramesSinkSpec } from '@pixelmapper/extension-api';
import { decodePreview, encodePreview } from '~/platform/tauri/engine-preview';
import type { SinkAssignment } from '../engine-host';
import type { FrameSendResult, RelaySocket } from './relay-socket';
import type { SinkDriverContext } from './sink-runtime';
import { ArtNetDriver } from './artnet-driver';
import { WsFramesDriver } from './ws-frames-driver';

/** Universes of the 1M-channel target. */
const UNIVERSES = 1960;
/** Ticks measured per step. */
const TICKS = 600;

const enabled = !!process.env.PM_BENCH_OUTPUT;

/** p50 / p99 / max of `samples` in ms, formatted. */
function stats(samples: number[]): string {
  const s = [...samples].sort((a, b) => a - b);
  const at = (q: number) => s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
  return `p50 ${at(0.5).toFixed(3)} ms, p99 ${at(0.99).toFixed(3)} ms, max ${s.at(-1)!.toFixed(3)} ms`;
}

/** Runs `fn` `TICKS` times after a warm-up and returns the per-call times. */
function time(fn: (i: number) => void): number[] {
  for (let i = 0; i < 50; i++) fn(i);
  const out: number[] = [];
  for (let i = 0; i < TICKS; i++) {
    const t0 = performance.now();
    fn(i);
    out.push(performance.now() - t0);
  }
  return out;
}

/** Relay socket stand-in: always ready, idle (bufferedAmount 0), keeps only buffer identities. */
class IdleSocket {
  ready = true;
  bufferedAmount = 0;
  readonly interceptors = new Set<(text: string) => boolean>();
  /** Distinct frame-set buffers seen (fresh allocations). */
  readonly buffers = new Set<ArrayBufferLike>();
  sends = 0;
  sendText(): boolean { return true; }
  sendFrame(data: Uint8Array): FrameSendResult {
    this.buffers.add(data.buffer);
    this.sends++;
    return 'sent';
  }
}

/** Context that ignores everything. */
const quiet: SinkDriverContext = { sent: () => {}, dropped: () => {}, error: () => {} };

/** A rendered frame of `n` universes with varying content. */
function dmxFrame(n: number, seed: number): Uint8Array {
  const dmx = new Uint8Array(n * 512);
  for (let i = 0; i < dmx.length; i += 97) dmx[i] = (i + seed) & 0xff;
  return dmx;
}

describe.skipIf(!enabled)('output path benchmark (PM_BENCH_OUTPUT=1)', { timeout: 120_000 }, () => {
  it('Art-Net driver at 1,960 universes', () => {
    const routes: ArtNetSinkRoute[] = Array.from({ length: UNIVERSES }, (_, i) => ({ universe: i + 1, target: { ip: '127.0.0.1', portAddress: i } }));
    const spec: SinkAssignment = { connectorId: 'a', spec: { kind: 'artnet', bridge: { transport: 'websocket', url: 'ws://x' }, routes, sync: true } };
    const rebuild = time(() => new ArtNetDriver(quiet).setSinks([spec]));
    console.log(`[bench] artnet setSinks (${UNIVERSES} routes): ${stats(rebuild)}`);

    const driver = new ArtNetDriver(quiet);
    driver.setSinks([spec]);
    const socket = new IdleSocket();
    driver.setSocket(socket as unknown as RelaySocket);
    const frames = [dmxFrame(UNIVERSES, 1), dmxFrame(UNIVERSES, 2)];
    const encode = time(i => driver.frame(frames[i & 1]!, i * 16));
    console.log(`[bench] artnet frame (${UNIVERSES} universes): ${stats(encode)}; fresh buffers ${socket.buffers.size} for ${socket.sends} frame sets`);
    expect(socket.sends).toBe(TICKS + 50);
  });

  it('ws-frames driver, 170 slots', () => {
    const slots = Array.from({ length: 170 }, (_, i) => ({ start: i * 510, count: 510, layout: { pin: i % 8, chipType: 'WS2812B', ledCount: 170, groupSize: 1, ledsPerMeter: 60 } }));
    const spec: WsFramesSinkSpec = { kind: 'ws-frames', url: 'ws://n', encoding: 'esp-pixels', slots };
    const driver = new WsFramesDriver(quiet);
    driver.setSinks([{ connectorId: 'w', spec }]);
    const socket = new IdleSocket();
    driver.setSocket(socket as unknown as RelaySocket);
    const dmx = dmxFrame(170, 3);
    console.log(`[bench] ws-frames frame (170 slots): ${stats(time(i => driver.frame(dmx, i)))}`);
  });

  it('preview copies at 1 MB', () => {
    const dmx = dmxFrame(UNIVERSES, 4);
    console.log(`[bench] preview dmx slice (1 MB): ${stats(time(() => dmx.slice()))}`);
    const encoded = encodePreview({ seq: 1, elapsedMs: 1, wallMs: 1, clock: { beatTime: 0, baseBeat: 0, speedTimeMs: 0, speed: 1 }, dmx });
    console.log(`[bench] desktop decodePreview (1 MB): ${stats(time(() => decodePreview(encoded)))}`);
  });
});

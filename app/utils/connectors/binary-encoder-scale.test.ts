// @vitest-environment node
/**
 * Engine packets at scale (ABI 11): u32 counts and indices, the u32 engine
 * frame length (no 64 KB limit), equivalence of the fast layout / channels
 * builders with the former formulas, and the 1M-channel scale scenario
 * through the real builders into the WASM engine.
 *
 * The 1M end-to-end run is opt-in (`PM_SCALE_E2E=1`); 100k channels run
 * always when `rs-engine/core/pkg` is built.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { enginePkgDir } from '~~/scripts/engine-packages';
import type { Channel } from '~/utils/engine/core/channel';
import type { ChannelChaserConfig, SpeedConfig } from '~/utils/engine/types';
import { Beam } from '~/utils/engine/core/beam';
import { Fixture } from '~/utils/engine/core/fixture';
import { beamWorld3, fixtureOrigin3 } from '~/utils/geometry/fixture-world-3d';
import { buildScaleFixtures, scaleValue } from '~/utils/engine/scale-scenario';
import {
  buildChannelsBin, buildLayoutBin, CHANNEL_TYPE_ID, ENGINE_FRAME_HEADER, NO_FINE_BYTE, TYPE_CHAN_BIN, TYPE_LAYOUT_BIN,
} from './binary-encoder';

// ── Helpers ──────────────────────────────────────

/** Header check; returns a DataView over the payload. */
function payload(packet: Uint8Array, type: number): DataView {
  const head = new DataView(packet.buffer, packet.byteOffset, ENGINE_FRAME_HEADER);
  expect(head.getUint8(0)).toBe(type);
  expect(head.getUint32(1, true)).toBe(packet.length - ENGINE_FRAME_HEADER);
  return new DataView(packet.buffer, packet.byteOffset + ENGINE_FRAME_HEADER, packet.length - ENGINE_FRAME_HEADER);
}

/** One decoded layout channel. */
interface LayoutChannel { group: number; dmx: number; type: number; x: number; y: number; z: number; res: number; fine0: number; fine1: number; head: number }

/** Decodes a layout packet v4. */
function decodeLayout(packet: Uint8Array): LayoutChannel[] {
  const v = payload(packet, TYPE_LAYOUT_BIN);
  let o = 4;
  const count = v.getUint32(o, true); o += 4;
  const out: LayoutChannel[] = [];
  for (let f = 0; f < count; f++) {
    const group = v.getUint32(o, true);
    const n = v.getUint32(o + 8, true);
    o += 12;
    for (let c = 0; c < n; c++, o += 32) {
      out.push({
        group, dmx: v.getUint32(o, true), type: v.getUint8(o + 4),
        x: v.getFloat32(o + 5, true), y: v.getFloat32(o + 9, true), z: v.getFloat32(o + 13, true),
        res: v.getUint8(o + 17), fine0: v.getUint32(o + 18, true), fine1: v.getUint32(o + 22, true), head: v.getUint32(o + 28, true),
      });
    }
  }
  expect(o).toBe(v.byteLength);
  return out;
}

/** Deterministic pseudo random 0–1 (mulberry32). */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const beat = (beatValue: number): SpeedConfig => ({ mode: 'beat', timeMs: 500, beatValue, beatOffset: 0 });

/** Static chaser of `v`. */
function fixed(v: number): ChannelChaserConfig {
  return { stepValues: [v], stepsCount: 1, activeEditStep: 0, isPlaying: false, stepDuration: beat(1), fadeDuration: beat(0) };
}

// ── Layout ───────────────────────────────────────

describe('layout packet v4', () => {
  it('positions every head exactly as beamWorld3 (oriented fixtures, kind and classic beams)', () => {
    const r = rng(7);
    const fixtures = Array.from({ length: 40 }, (_, i) => {
      const beams = Array.from({ length: 1 + (i % 5) }, (_, b) => {
        const beam = new Beam(`b${b % 4}`, r() - 0.5, r() - 0.5, (r() - 0.5) * 0.2); // b0 twice when 5 beams: last wins
        if (i % 3 === 0) beam.offsetPx = { x: (r() - 0.5) * 80, y: (r() - 0.5) * 80 };
        return beam;
      });
      const channels: Channel[] = ['RED', 'GREEN', 'BLUE', 'DIMMER', 'PAN'].map((type, c) => ({
        type, addressOffset: c, role: 'COLOR', colorValue: '#FFFFFF', defaultValue: 0,
        // Some channels without a beam, one with an unknown beam id.
        beamId: c === 3 ? undefined : c === 4 ? 'missing' : `b${(c + i) % beams.length}`,
        chaserConfig: fixed(c),
        ...(c === 4 ? { resolution: 2, fineAddressOffsets: [4] } : {}),
      }) as unknown as Channel);
      const f = new Fixture(`f${i}`, channels, 1 + i * 5 + 70_000);
      f.fixturePosition = { x: r(), y: r() };
      f.rotation = r() * 360;
      f.tiltX = (r() - 0.5) * 180;
      f.rollZ = (r() - 0.5) * 180;
      f.positionZ = r() * 0.3;
      f.fixtureSize = { x: 0.5 + r(), y: 0.5 + r() };
      f.beams = beams;
      return f;
    });
    const decoded = decodeLayout(buildLayoutBin(fixtures));
    let k = 0;
    fixtures.forEach((f, g) => {
      const byId = new Map(f.beams.map(b => [b.id, b]));
      const headOf = new Map(f.beams.map((b, bi) => [b.id, bi]));
      for (const ch of f.channels) {
        const d = decoded[k++]!;
        const beam = ch.beamId ? byId.get(ch.beamId) : undefined;
        const p = beam ? beamWorld3(f, beam) : fixtureOrigin3(f);
        expect([d.x, d.y, d.z]).toEqual([Math.fround(p.x), Math.fround(p.y), Math.fround(p.z)]);
        expect(d.group).toBe(g);
        expect(d.dmx).toBe(f.startAddress - 1 + ch.addressOffset);
        expect(d.dmx).toBeGreaterThan(0xffff);
        expect(d.type).toBe(CHANNEL_TYPE_ID[ch.type]);
        expect(d.head).toBe(ch.beamId !== undefined ? (headOf.get(ch.beamId) ?? 0) : 0);
        expect(d.fine0).toBe(ch.fineAddressOffsets ? f.startAddress - 1 + ch.fineAddressOffsets[0]! : NO_FINE_BYTE);
        expect(d.fine1).toBe(NO_FINE_BYTE);
      }
    });
  });

  it('carries more than 65,535 fixtures in a packet far above 64 KB', () => {
    const fixtures = Array.from({ length: 70_000 }, (_, i) => new Fixture(i, [{ type: 'DIMMER', addressOffset: 0, chaserConfig: fixed(1) } as unknown as Channel], 1 + i * 15));
    const packet = buildLayoutBin(fixtures);
    expect(packet.length).toBe(ENGINE_FRAME_HEADER + 8 + 70_000 * (12 + 32));
    const decoded = decodeLayout(packet);
    expect(decoded).toHaveLength(70_000);
    expect(decoded[69_999]).toMatchObject({ group: 69_999, dmx: 69_999 * 15 });
  });

  it('carries head indices above 65,535 (one fixture with 70,000 beams)', () => {
    const HEADS = 70_000;
    // One DIMMER channel per beam; the head index is the beam's index.
    const beams = Array.from({ length: HEADS }, (_, b) => new Beam(`b${b}`, (b % 300) / 300 - 0.5, Math.floor(b / 300) / 300 - 0.5, 0));
    const channels = beams.map((b, c) => ({ type: 'DIMMER', addressOffset: c, beamId: b.id, chaserConfig: fixed(1) }) as unknown as Channel);
    const f = new Fixture('wide', channels, 1);
    f.beams = beams;
    const decoded = decodeLayout(buildLayoutBin([f]));
    expect(decoded).toHaveLength(HEADS);
    expect(decoded.every((d, c) => d.head === c)).toBe(true);
    expect(decoded[HEADS - 1]!.head).toBeGreaterThan(0xffff);
  });
});

// ── Channels ─────────────────────────────────────

/** The former grouping key (string of every encoded field). */
function referenceKey(cfg: ChannelChaserConfig): string {
  const speed = (s: SpeedConfig) => `${s.mode}:${s.timeMs}:${s.beatValue}:${s.beatOffset}`;
  return `${cfg.stepsCount}|${cfg.isPlaying ? 1 : 0}|${cfg.activeEditStep}|${speed(cfg.stepDuration)}|${speed(cfg.fadeDuration)}|`
    + `${cfg.playback ?? 'loop'}|${cfg.cycle ?? 0}|${(cfg.stepLengths ?? []).slice(0, 255).join(',')}|${cfg.stepValues.slice(0, cfg.stepsCount).join(',')}`;
}

/** Groups (first config, dmx indices) by the former string key, in first-seen order. */
function referenceGroups(fixtures: Fixture[]): { key: string; dmx: number[] }[] {
  const groups = new Map<string, number[]>();
  for (const f of fixtures) {
    for (const ch of f.channels) {
      const key = referenceKey(ch.chaserConfig);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(f.startAddress - 1 + ch.addressOffset);
    }
  }
  return [...groups].map(([key, dmx]) => ({ key, dmx }));
}

/** Decodes the entry list (dmx indices) of a channels packet v4. */
function decodeChannelGroups(packet: Uint8Array): number[][] {
  const v = payload(packet, TYPE_CHAN_BIN);
  let o = 0;
  const groups: number[][] = [];
  const count = v.getUint32(o, true); o += 4;
  for (let g = 0; g < count; g++) {
    const n = v.getUint32(o, true); o += 4;
    groups.push(Array.from({ length: n }, (_, i) => v.getUint32(o + i * 4, true)));
    o += n * 4;
    const steps = v.getUint8(o); o += 3 + 26 + steps * 4;
    o += 5;
    o += 1 + v.getUint8(o) * 4;
    o += 4; // v4: own section
  }
  expect(o).toBe(v.byteLength);
  return groups;
}

describe('channels packet v4', () => {
  it('groups exactly like the former string key (edge cases included)', () => {
    const r = rng(3);
    const pick = <T>(list: T[]) => list[Math.floor(r() * list.length)]!;
    const variants: ChannelChaserConfig[] = [];
    for (let i = 0; i < 400; i++) {
      const steps = pick([1, 2, 3]);
      variants.push({
        stepValues: Array.from({ length: pick([steps, steps + 1, Math.max(0, steps - 1)]) }, () => pick([0, -0, 1, 255, NaN, 0.5])),
        stepsCount: steps, activeEditStep: pick([0, 1]), isPlaying: pick([true, false]),
        stepDuration: { mode: pick(['beat', 'time']), timeMs: pick([500, 1000]), beatValue: pick([1, 0.5]), beatOffset: 0 },
        fadeDuration: beat(pick([0, 0.25])),
        ...(r() < 0.3 ? { playback: pick(['loop', 'pingpong'] as const) } : {}),
        ...(r() < 0.3 ? { cycle: pick([0, 4]) } : {}),
        ...(r() < 0.3 ? { stepLengths: Array.from({ length: pick([0, 1, 2]) }, () => pick([1, 2])) } : {}),
      });
    }
    // 3,000 channels over the variants: shared objects, equal copies and distinct configs.
    const channels = Array.from({ length: 3_000 }, (_, c) => {
      const base = pick(variants);
      const chaserConfig = r() < 0.5 ? base : structuredClone(base);
      return { type: 'DIMMER', addressOffset: c, chaserConfig } as unknown as Channel;
    });
    const fixtures = [new Fixture('a', channels.slice(0, 1500), 1), new Fixture('b', channels.slice(1500), 100_001)];
    expect(decodeChannelGroups(buildChannelsBin(fixtures))).toEqual(referenceGroups(fixtures).map(g => g.dmx));
  });

  it('carries DMX indices above 65,535', () => {
    const fixtures = buildScaleFixtures({ channels: 140_000, variant: 'own-static' });
    const groups = decodeChannelGroups(buildChannelsBin(fixtures));
    const all = groups.flat().sort((a, b) => a - b);
    expect(all).toHaveLength(140_000);
    expect(all[all.length - 1]).toBeGreaterThan(0xffff);
  });
});

// ── Scale scenario through the WASM engine ───────

const corePkg = enginePkgDir('rs-engine-core');
const FULL = process.env.PM_SCALE_E2E === '1';

describe.skipIf(!existsSync(join(corePkg, 'rs_engine_core_bg.wasm')))('scale scenario through the WASM engine', () => {
  /** Builds the scenario, dispatches layout + channels, renders and checks every channel. */
  async function run(channels: number): Promise<void> {
    const mod = await import(join(corePkg, 'rs_engine_core.js'));
    await mod.default({ module_or_path: readFileSync(join(corePkg, 'rs_engine_core_bg.wasm')) });
    const engine = new mod.WasmEngine();
    try {
      engine.reset_clock(120);
      const fixtures = buildScaleFixtures({ channels, variant: 'own-static' });
      const t0 = performance.now();
      const layout = buildLayoutBin(fixtures);
      const t1 = performance.now();
      const chans = buildChannelsBin(fixtures);
      const t2 = performance.now();
      process.stderr.write(`[scale e2e] ${channels} channels: layout ${(t1 - t0).toFixed(0)} ms (${layout.length} B), channels ${(t2 - t1).toFixed(0)} ms (${chans.length} B)\n`);
      expect(engine.dispatch(TYPE_LAYOUT_BIN, layout.subarray(ENGINE_FRAME_HEADER))).toBe(fixtures.length);
      expect(engine.dispatch(TYPE_CHAN_BIN, chans.subarray(ENGINE_FRAME_HEADER))).toBeGreaterThan(0);
      engine.render(0, 16);
      const dmx: Uint8Array = engine.get_dmx_view();
      // Every pixel channel outputs its own value (strips start at each universe).
      let bad = 0;
      for (const f of fixtures) {
        const first = Number(String(f.id).slice('strip-'.length)) - 1;
        f.channels.forEach((ch, c) => {
          if (dmx[f.startAddress - 1 + ch.addressOffset] !== scaleValue(first * 510 + c)) bad++;
        });
      }
      expect(bad).toBe(0);
    }
    finally {
      engine.free();
    }
  }

  it('100k channels: every channel outputs its own value', () => run(100_000), 120_000);
  it.runIf(FULL)('1M channels: every channel outputs its own value', () => run(1_000_000), 600_000);
});

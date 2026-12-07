// @vitest-environment node
/**
 * Effects packet 0x17 v7 (motion features): pulse kind, pass, rotate arms /
 * twist, expand origins (handles / random with the selection bounds) and
 * the easing curve LUT — encoded, decoded back, and run through the real
 * engine when `rs-engine/core/pkg` is built.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { enginePkgDir } from '~~/scripts/engine-packages';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { ChannelChaserConfig, SpeedConfig } from '~/utils/engine/types';
import type { Effect, MotionSegment } from '~/utils/effects/types';
import { CURVE_LUT_SIZE } from '~/utils/effects/motion-features';
import { buildChannelsBin, buildEffectsBin, buildLayoutBin, TYPE_CHAN_BIN, TYPE_EFFECTS_BIN } from './binary-encoder';

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Little-endian reader. */
class Reader {
  private dv: DataView;
  pos = 0;
  constructor(bytes: Uint8Array) {
    this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  u8(): number { return this.dv.getUint8(this.pos++); }
  u16(): number { const v = this.dv.getUint16(this.pos, true); this.pos += 2; return v; }
  u32(): number { const v = this.dv.getUint32(this.pos, true); this.pos += 4; return v; }
  f32(): number { const v = this.dv.getFloat32(this.pos, true); this.pos += 4; return v; }
  skip(n: number): void { this.pos += n; }
}

const beats = (beatValue: number): SpeedConfig => ({ mode: 'beat', timeMs: 500, beatValue, beatOffset: 0 });

/** A static dimmer chaser. */
function dimmer(v: number): ChannelChaserConfig {
  return { stepValues: [v], stepsCount: 1, activeEditStep: 0, isPlaying: false, stepDuration: beats(1), fadeDuration: beats(0) };
}

/** Dimmer fixtures at (x, y), one channel each, consecutive addresses. */
function rig(points: [number, number][]): Fixture[] {
  return points.map(([x, y], i) => ({
    id: `f${i}`, startAddress: 1 + i, beams: [], fixturePosition: { x, y }, positionZ: 0,
    channels: [{ type: 'DIMMER', addressOffset: 0, chaserConfig: dimmer(200) }],
  }) as unknown as Fixture);
}

/** A segment over the whole motion with a hold-only envelope. */
function segment(extra: Partial<MotionSegment> = {}): MotionSegment {
  return {
    id: 's', start: 0, end: 1, row: 0, kind: 'travel', origin: { x: 0, y: 0.5 }, target: { x: 0.5, y: 0.5 },
    front: 'band', envelope: { attack: 0, hold: 1, release: 0, gap: 0, repeat: 1 }, easing: 'linear', strength: 1,
    ...extra,
  };
}

/** An intensity effect on `fixtures` (4-beat layers). */
function effect(fixtures: Fixture[], segments: MotionSegment[]): Effect {
  return {
    id: 'fx', category: 'intensity', layer: 'motion', fixtureIds: fixtures.map(f => f.id),
    motion: { timing: { speed: beats(4), playback: 'loop' }, items: segments },
    texture: { timing: { speed: beats(4), playback: 'loop' }, items: [] },
  };
}

/** Reader at the first segment's kind byte of a one-effect, one-segment packet (1 type, 1 mask byte). */
function atKind(packet: Uint8Array): Reader {
  const r = new Reader(packet.subarray(5));
  expect(r.u8()).toBe(9); // packet version
  r.skip(4 + 4 + 1 + 1 + 4 + 1 + 2 * (13 + 1 + 4) + 9); // count, key, types, mask, timings, chaser cycles
  expect(r.u16()).toBe(1); // one segment
  r.skip(8 + 1 + 1 + 2); // start, end, view, blend, row
  return r;
}

/** The v7 tail after the (empty) rank list. */
function tail(r: Reader) {
  r.skip(1 + 1 + 24 + 16 + 2 + 1 + 4 + 1 + 1 + 4); // kind … rank count
  r.skip(r.u32() * 12); // rank entries (u32 fixture index, head, rank)
  const head = { pass: r.u8(), arms: r.u8(), twist: r.f32(), mode: r.u8(), sequence: r.u8(), count: r.u8(), seed: r.u32() };
  const bounds = [r.f32(), r.f32(), r.f32(), r.f32()].map(v => Math.round(v * 1000) / 1000);
  const origins = Array.from({ length: r.u16() }, () => [r.f32(), r.f32()].map(v => Math.round(v * 1000) / 1000));
  const curve = Array.from({ length: r.u16() }, () => r.u16() / 0xffff);
  return { ...head, bounds, origins, curve };
}

/** Encodes one segment on `fixtures` and decodes its tail. */
function encode(seg: MotionSegment, fixtures = rig([[0.2, 0.3], [0.6, 0.7]])) {
  const r = atKind(buildEffectsBin([effect(fixtures, [seg])], fixtures));
  const kind = r.u8();
  r.pos -= 1;
  return { kind, ...tail(r) };
}

// ── Encoding ─────────────────────────────────────────────────────────────────

describe('buildEffectsBin v7 motion features', () => {
  it('encodes an old-format segment as today (through, 1 arm, handles, no curve)', () => {
    expect(encode(segment())).toEqual({
      kind: 0, pass: 0, arms: 1, twist: 0, mode: 0, sequence: 0, count: 1, seed: 0, bounds: [0, 0, 1, 1], origins: [], curve: [],
    });
  });

  it('encodes the pulse kind as 4', () => {
    expect(encode(segment({ kind: 'pulse' })).kind).toBe(4);
  });

  it('encodes the pass (and ignores it where it does not apply)', () => {
    expect(encode(segment({ pass: 'fill' })).pass).toBe(1);
    expect(encode(segment({ kind: 'expand', pass: 'clear' })).pass).toBe(2);
    expect(encode(segment({ kind: 'pattern', pass: 'fill', pattern: { unit: 'fixture', order: 'patch', fold: 1 } })).pass).toBe(0);
    expect(encode(segment({ kind: 'pulse', pass: 'fill' })).pass).toBe(0);
  });

  it('encodes rotate arms (clamped 1–8) and twist; other kinds send the defaults', () => {
    const t = encode(segment({ kind: 'rotate', arms: 3, twist: -0.5 }));
    expect([t.arms, t.twist]).toEqual([3, -0.5]);
    expect(encode(segment({ kind: 'rotate', arms: 20 })).arms).toBe(8);
    expect([encode(segment({ arms: 3, twist: 1 })).arms, encode(segment({ arms: 3, twist: 1 })).twist]).toEqual([1, 0]);
  });

  it('encodes further expand origins and the sequence', () => {
    const t = encode(segment({ kind: 'expand', radius: 0.2, origins: [{ x: 0.8, y: 0.2 }, { x: 0.4, y: 0.9 }], sequence: 'chain' }));
    expect(t.origins).toEqual([[0.8, 0.2], [0.4, 0.9]]);
    expect(t.sequence).toBe(1);
    // Travel never sends origins.
    expect(encode(segment({ origins: [{ x: 0.8, y: 0.2 }] })).origins).toEqual([]);
  });

  it('encodes random origins with count, seed and the selection bounds', () => {
    const t = encode(segment({ kind: 'expand', radius: 0.2, originMode: 'random', originCount: 3, originSeed: 1234, origins: [{ x: 0.9, y: 0.9 }] }));
    expect([t.mode, t.count, t.seed]).toEqual([1, 3, 1234]);
    expect(t.bounds).toEqual([0.2, 0.3, 0.6, 0.7]); // the two fixtures
    expect(t.origins).toEqual([]); // random ignores the handles
  });

  it('samples a drawn easing curve into the LUT (enum easing sends none)', () => {
    const t = encode(segment({ curve: [{ pos: 0, value: 0 }, { pos: 0.5, value: 1 }, { pos: 1, value: 0 }] }));
    expect(t.curve).toHaveLength(CURVE_LUT_SIZE);
    expect(t.curve[0]).toBe(0);
    expect(t.curve[CURVE_LUT_SIZE - 1]).toBe(0);
    expect(Math.max(...t.curve)).toBeGreaterThan(0.99);
    expect(encode(segment({ easing: 'ease-in' })).curve).toEqual([]);
    expect(encode(segment({ kind: 'pulse', curve: [{ pos: 0, value: 1 }, { pos: 1, value: 0 }] })).curve).toEqual([]);
  });
});

// ── Round trip through the engine ────────────────────────────────────────────

const corePkg = enginePkgDir('rs-engine-core');

describe.skipIf(!existsSync(join(corePkg, 'rs_engine_core_bg.wasm')))('engine round trip v7', () => {
  /** Loads the engine with `fixtures` and `fx`, returns a renderer of DMX values at a beat. */
  async function engineWith(fixtures: Fixture[], fx: Effect) {
    const mod = await import(join(corePkg, 'rs_engine_core.js'));
    await mod.default({ module_or_path: readFileSync(join(corePkg, 'rs_engine_core_bg.wasm')) });
    const engine = new mod.WasmEngine();
    engine.reset_clock(120);
    expect(engine.dispatch(0x14, buildLayoutBin(fixtures).subarray(5))).toBe(fixtures.length);
    expect(engine.dispatch(TYPE_CHAN_BIN, buildChannelsBin(fixtures).subarray(5))).toBeGreaterThan(0);
    expect(engine.dispatch(TYPE_EFFECTS_BIN, buildEffectsBin([fx], fixtures).subarray(5))).toBe(1);
    return {
      at(beat: number): number[] {
        engine.render(beat * 500, 16);
        return [...engine.get_dmx_view().slice(0, fixtures.length)];
      },
      free: () => engine.free(),
    };
  }

  it('renders a pulse on every fixture at once', async () => {
    const fixtures = rig([[0.1, 0.5], [0.9, 0.5]]);
    const pulse = segment({ kind: 'pulse', envelope: { attack: 0, hold: 1, release: 0, gap: 1, repeat: 2 } });
    const e = await engineWith(fixtures, effect(fixtures, [pulse]));
    expect(e.at(0.5)).toEqual([200, 200]);
    expect(e.at(1.5)).toEqual([0, 0]);
    e.free();
  });

  it('renders a fill that stays lit behind the front', async () => {
    const fixtures = rig([[0.1, 0.5], [0.35, 0.5]]);
    const e = await engineWith(fixtures, effect(fixtures, [segment({ pass: 'fill' })]));
    expect(e.at(2)).toEqual([200, 0]);
    expect(e.at(3)).toEqual([200, 200]);
    e.free();
  });
});

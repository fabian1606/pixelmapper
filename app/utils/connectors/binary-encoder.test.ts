// @vitest-environment node
/**
 * Engine packet encoders of the effect editor (plan §3.1, §3.2): chaser
 * packet 0x15 v2 and effects packet 0x17. Fields are decoded back with a
 * small reader; when `rs-engine/core/pkg` is built, the packets also go
 * through the real engine (round trip incl. rendering).
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { enginePkgDir } from '~~/scripts/engine-packages';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { ChannelChaserConfig, SpeedConfig } from '~/utils/engine/types';
import type { Effect, MotionSegment, Texture } from '~/utils/effects/types';
import {
  buildChannelsBin, buildEffectsBin, buildLayoutBin, categoryChannelTypeIds, CHANNEL_TYPE_ID,
  EFFECTS_BIN_VERSION, ENGINE_FRAME_HEADER, fixtureIdHash, strengthLut, STRENGTH_LUT_SIZE, textureParams,
  TYPE_CHAN_BIN, TYPE_EFFECTS_BIN,
} from './binary-encoder';

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Little-endian reader over a packet payload. */
class Reader {
  private dv: DataView;
  pos = 0;
  constructor(private bytes: Uint8Array) {
    this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  u8(): number { return this.dv.getUint8(this.pos++); }
  u16(): number { const v = this.dv.getUint16(this.pos, true); this.pos += 2; return v; }
  u32(): number { const v = this.dv.getUint32(this.pos, true); this.pos += 4; return v; }
  f32(): number { const v = this.dv.getFloat32(this.pos, true); this.pos += 4; return v; }
  speed(): [number, number, number, number] { return [this.u8(), this.f32(), this.f32(), this.f32()]; }
  get done(): boolean { return this.pos === this.bytes.length; }
}

/** Payload of a framed packet after checking its engine header (`u8 type; u32 length`). */
function payload(packet: Uint8Array, type: number): Uint8Array {
  const header = new DataView(packet.buffer, packet.byteOffset, ENGINE_FRAME_HEADER);
  expect(header.getUint8(0)).toBe(type);
  expect(header.getUint32(1, true)).toBe(packet.length - ENGINE_FRAME_HEADER);
  return packet.subarray(ENGINE_FRAME_HEADER);
}

/** A beat speed. */
function beats(beatValue: number, beatOffset = 0): SpeedConfig {
  return { mode: 'beat', timeMs: 500, beatValue, beatOffset };
}

/** A chaser with `values`. */
function chaser(values: number[], extra: Partial<ChannelChaserConfig> = {}): ChannelChaserConfig {
  return {
    stepValues: values, stepsCount: values.length, activeEditStep: 0, isPlaying: values.length > 1,
    stepDuration: beats(1), fadeDuration: beats(0), ...extra,
  };
}

/** A minimal fixture (only the fields the encoders read). */
function fixture(id: string, startAddress: number, x: number, channels: [string, ChannelChaserConfig][]): Fixture {
  return {
    id, startAddress, beams: [], fixturePosition: { x, y: 0.5 }, positionZ: 0,
    channels: channels.map(([type, chaserConfig], i) => ({ type, addressOffset: i, chaserConfig })),
  } as unknown as Fixture;
}

/** A travel segment over the whole motion. */
function segment(extra: Partial<MotionSegment> = {}): MotionSegment {
  return {
    id: 's1', start: 0, end: 1, row: 0, kind: 'travel', origin: { x: 0, y: 0.5 }, target: { x: 0.5, y: 0.5 },
    front: 'band', envelope: { attack: 0, hold: 1, release: 0, gap: 0, repeat: 1 }, easing: 'linear', strength: 1,
    ...extra,
  };
}

/** A noise texture. */
function texture(extra: Partial<Texture> = {}): Texture {
  return { id: 't1', start: 0, end: 1, row: 0, kind: 'noise', anchor: 'progress', strengthCurve: [], params: {}, ...extra };
}

/** An effect on the given fixtures. */
function effect(fixtureIds: string[], extra: Partial<Effect> = {}): Effect {
  return {
    id: 'fx-1', category: 'intensity', layer: 'motion', fixtureIds,
    motion: { timing: { speed: beats(4), playback: 'loop' }, items: [] },
    texture: { timing: { speed: beats(4), playback: 'loop' }, items: [] },
    ...extra,
  };
}

// ── Channels packet 0x15 v4 ───────────────────────────────────────────────────

describe('buildChannelsBin v4', () => {
  it('appends playback, cycle, step lengths and the own section to every chaser', () => {
    const c = chaser([10, 20, 30], { playback: 'pingpong', cycle: 8, stepLengths: [1, 2, 1] });
    const r = new Reader(payload(buildChannelsBin([fixture('a', 1, 0, [['DIMMER', c]])]), TYPE_CHAN_BIN));
    expect(r.u32()).toBe(1); // entries
    expect(r.u32()).toBe(1); // dmx count
    expect(r.u32()).toBe(0); // dmx index
    expect([r.u8(), r.u8(), r.u8()]).toEqual([3, 0, 1]);
    r.speed();
    r.speed();
    expect([r.f32(), r.f32(), r.f32()]).toEqual([10, 20, 30]);
    expect(r.u8()).toBe(1); // pingpong
    expect(r.f32()).toBe(8);
    expect(r.u8()).toBe(3);
    expect([r.f32(), r.f32(), r.f32()]).toEqual([1, 2, 1]);
    expect(r.f32()).toBe(4); // own section: 1 + 2 + 1 beats
    expect(r.done).toBe(true);
  });

  it('sends the own section as the f64 sum of the step lengths (0 when static)', () => {
    const section = (c: ChannelChaserConfig) => {
      const bytes = payload(buildChannelsBin([fixture('a', 1, 0, [['DIMMER', c]])]), TYPE_CHAN_BIN);
      return new DataView(bytes.buffer, bytes.byteOffset + bytes.length - 4).getFloat32(0, true);
    };
    // 3 × 0.1 beats: f32 of the f64 sum, not the sum of three f32 lengths.
    expect(section(chaser([1, 2, 3], { stepDuration: beats(0.1) }))).toBe(Math.fround(0.1 + 0.1 + 0.1));
    expect(section(chaser([1, 2, 3], { stepLengths: [0.5, -1] }))).toBe(Math.fround(0.5 + 0 + 1));
    expect(section(chaser([1, 2, 3], { isPlaying: false }))).toBe(0);
    expect(section(chaser([1]))).toBe(0);
  });

  it('defaults to loop, no cycle and no own lengths', () => {
    const r = new Reader(payload(buildChannelsBin([fixture('a', 1, 0, [['DIMMER', chaser([5])]])]), TYPE_CHAN_BIN));
    r.u32(); r.u32(); r.u32(); r.u8(); r.u8(); r.u8(); r.speed(); r.speed(); r.f32();
    expect([r.u8(), r.f32(), r.u8(), r.f32()]).toEqual([0, 0, 0, 0]);
    expect(r.done).toBe(true);
  });

  it('groups only chasers with equal v2 fields', () => {
    const base = chaser([1, 2]);
    const count = (other: ChannelChaserConfig) =>
      new Reader(payload(buildChannelsBin([fixture('a', 1, 0, [['DIMMER', base], ['RED', other]])]), TYPE_CHAN_BIN)).u32();
    expect(count({ ...base })).toBe(1);
    expect(count({ ...base, playback: 'once-hold' })).toBe(2);
    expect(count({ ...base, cycle: 4 })).toBe(2);
    expect(count({ ...base, stepLengths: [1, 3] })).toBe(2);
  });
});

// ── Effects packet 0x17 ───────────────────────────────────────────────────────

describe('buildEffectsBin', () => {
  it('encodes an empty list as version + count', () => {
    expect([...payload(buildEffectsBin([], []), TYPE_EFFECTS_BIN)]).toEqual([EFFECTS_BIN_VERSION, 0, 0, 0, 0]);
  });

  it('encodes every field of an effect, segment and texture', () => {
    const fixtures = Array.from({ length: 10 }, (_, i) => fixture(`f${i}`, 1 + i, i / 10, [['DIMMER', chaser([255])]]));
    const fx = effect(['f1', 'f9'], {
      motion: {
        timing: { speed: beats(8, 0.5), playback: 'pingpong' },
        items: [segment({ kind: 'expand', front: 'ring', radius: 0.3, target: undefined, easing: 'ease-out', strength: 0.7,
          envelope: { attack: 1, hold: 2, release: 3, gap: 4, repeat: 3 } })],
      },
      texture: {
        timing: { speed: { mode: 'time', timeMs: 2000, beatValue: 1, beatOffset: 0 }, playback: 'once-hold' },
        items: [texture({ start: 0.25, end: 0.75, params: { coherence: 0.8, rate: 4 }, strengthCurve: [{ pos: 0, value: 0 }, { pos: 1, value: 1 }] })],
      },
    });
    const bytes = payload(buildEffectsBin([fx], fixtures), TYPE_EFFECTS_BIN);
    const types = categoryChannelTypeIds('intensity');
    expect(types).toEqual([CHANNEL_TYPE_ID.DIMMER]);
    // 5 header + 58 per effect + types + 2 mask bytes + 104 per segment (71 + motion tail 33) + 219 per texture (190 + texture tail 29).
    expect(bytes.length).toBe(5 + 58 + types.length + 2 + 104 + 219);

    const r = new Reader(bytes);
    expect([r.u8(), r.u32()]).toEqual([9, 1]);
    expect(r.u32()).toBe(fixtureIdHash('fx-1'));
    expect(r.u8()).toBe(1);
    expect(r.u8()).toBe(13);
    expect(r.u32()).toBe(2);
    expect([r.u8(), r.u8()]).toEqual([0b10, 0b10]); // f1 → bit 1, f9 → byte 1 bit 1
    // Motion timing: beat 8, offset 0.5, pingpong, cycle 8 (only beat layer with items).
    expect(r.speed()).toEqual([1, 500, 8, 0.5]);
    expect([r.u8(), r.f32()]).toEqual([1, 8]);
    // Texture timing: time 2000 ms, once-hold, cycle 2000 (only time layer).
    expect(r.speed()).toEqual([0, 2000, 1, 0]);
    expect([r.u8(), r.f32()]).toEqual([2, 2000]);
    // No chaser cycles without a cycle source.
    expect([r.u8(), r.f32(), r.f32()]).toEqual([0, 0, 0]);
    // Segment.
    expect(r.u16()).toBe(1);
    expect([r.f32(), r.f32(), r.u8()]).toEqual([0, 1, 0]); // view top
    expect([r.u8(), r.u16()]).toEqual([0, 0]); // blend add (default), row 0
    expect([r.u8(), r.u8()]).toEqual([1, 1]); // expand, ring
    expect([r.f32(), r.f32(), r.f32(), r.f32()]).toEqual([0, 0.5, 0, 0.5]); // no target → origin
    expect(r.f32()).toBeCloseTo(0.3);
    expect(r.f32()).toBe(0); // no spot width
    expect([r.f32(), r.f32(), r.f32(), r.f32(), r.u16(), r.u8()]).toEqual([1, 2, 3, 4, 3, 2]);
    expect(r.f32()).toBeCloseTo(0.7);
    expect([r.u8(), r.u8(), r.u32(), r.u32()]).toEqual([0, 1, 0, 0]); // drawn order, fold 1, no ranks
    // Motion tail: through, 1 arm, no twist, handles, together, count 1, seed 0, unit bounds, no origins, no curve.
    expect([r.u8(), r.u8(), r.f32(), r.u8(), r.u8(), r.u8(), r.u32()]).toEqual([0, 1, 0, 0, 0, 1, 0]);
    expect([r.f32(), r.f32(), r.f32(), r.f32(), r.u16(), r.u16()]).toEqual([0, 0, 1, 1, 0, 0]);
    // Texture.
    expect(r.u16()).toBe(1);
    expect([r.f32(), r.f32(), r.u8()]).toEqual([0.25, 0.75, 0]); // view top
    expect([r.u8(), r.u16()]).toEqual([1, 0]); // blend multiply (default), row 0
    expect([r.u8(), r.u8()]).toEqual([0, 0]); // noise, progress
    expect([r.f32(), r.f32(), r.f32(), r.f32()]).toEqual([0, 0, 0, 0]); // no area
    const lut = Array.from({ length: STRENGTH_LUT_SIZE }, () => r.f32());
    expect(lut[0]).toBe(0);
    expect(lut[31]).toBe(1);
    expect(lut[15]).toBeCloseTo(15 / 31);
    const params = Array.from({ length: 8 }, () => r.f32());
    expect(params[2]).toBeCloseTo(0.8); // coherence
    expect(params[5]).toBe(4); // rate
    expect(params[0]).toBe(0.5); // frequency default
    expect(params[6]).toBe(0); // drift default
    // Texture tail: pixel, flash, hard, none, no arrow, no units, no entries (u32 counts).
    expect([r.u8(), r.u8(), r.u8(), r.u8(), r.u8()]).toEqual([0, 0, 0, 0, 0]);
    expect([r.f32(), r.f32(), r.f32(), r.f32(), r.u32(), r.u32()]).toEqual([0, 0, 0, 0, 0, 0]);
    expect(r.done).toBe(true);
  });

  it('sends the chaser cycles of the cycle source per unit (v8)', () => {
    // Steps 3 × 4 beats = 12 > motion 8 beats; texture 2000 ms.
    const steps = chaser([0, 128, 255], { stepDuration: beats(4) });
    const fixtures = [fixture('a', 1, 0, [['DIMMER', steps]])];
    const fx = effect(['a'], {
      motion: { timing: { speed: beats(8), playback: 'loop' }, items: [segment()] },
      texture: { timing: { speed: { mode: 'time', timeMs: 2000, beatValue: 1, beatOffset: 0 }, playback: 'loop' }, items: [texture()] },
    });
    const cycles = (source: (e: Effect) => Effect | null) => {
      const r = new Reader(payload(buildEffectsBin([fx], fixtures, [], undefined, source), TYPE_EFFECTS_BIN));
      r.u8(); r.u32(); r.u32(); r.u8(); r.u8(); r.u32(); r.u8();
      r.speed(); r.u8(); r.f32(); r.speed(); r.u8(); r.f32();
      return [r.u8(), r.f32(), r.f32()];
    };
    expect(cycles(e => e)).toEqual([1, 12, 2000]);
    // A drag preview takes the committed effect's cycles (motion 16 beats there).
    const committed = { ...fx, motion: { ...fx.motion, timing: { speed: beats(16), playback: 'loop' as const } } };
    expect(cycles(() => committed)).toEqual([1, 16, 2000]);
    expect(cycles(() => null)).toEqual([0, 0, 0]);
  });

  it('includes playing steps of the same unit in the cycle', () => {
    // Steps: 3 × 4 beats = 12 > motion 8 beats.
    const steps = chaser([0, 128, 255], { stepDuration: beats(4) });
    const fixtures = [fixture('a', 1, 0, [['DIMMER', steps]])];
    const fx = effect(['a'], { motion: { timing: { speed: beats(8), playback: 'loop' }, items: [segment()] } });
    const r = new Reader(payload(buildEffectsBin([fx], fixtures), TYPE_EFFECTS_BIN));
    r.u8(); r.u32(); r.u32(); r.u8(); r.u8(); r.u32(); r.u8();
    r.speed();
    expect([r.u8(), r.f32()]).toEqual([0, 12]);
  });

  it('samples strength curves and texture params', () => {
    expect(strengthLut([])).toEqual(new Array(STRENGTH_LUT_SIZE).fill(1));
    const hump = strengthLut([{ pos: 0.5, value: 1 }, { pos: 0, value: 0 }, { pos: 1, value: 0 }]);
    expect(hump[0]).toBe(0);
    expect(hump[31]).toBe(0);
    expect(Math.max(...hump)).toBeGreaterThan(0.95);
    expect(textureParams(texture({ kind: 'sparkle', params: { frequency: 1, density: 0.6 } }))).toEqual([0.6, 0.3, 0, 0, 0, 0, 0, 0]);
    expect(textureParams(texture({ kind: 'strobe', params: { rate: 0.5, scatter: 1 } }))).toEqual([0.5, 0.3, 1, 0, 0, 0, 0, 0]);
  });

  it('frames a large rig above 64 KB with its u32 length', () => {
    const fixtures = Array.from({ length: 300 }, (_, i) => fixture(`f${i}`, 1 + i * 4, i / 300, [['RED', chaser([1])], ['GREEN', chaser([1])], ['BLUE', chaser([1])], ['DIMMER', chaser([1])]]));
    const fx = (i: number) => effect([`f${i}`], {
      id: `fx-${i}`, category: 'color',
      motion: { timing: { speed: beats(4), playback: 'loop' }, items: [segment(), segment()] },
      texture: { timing: { speed: beats(4), playback: 'loop' }, items: [texture()] },
    });
    // 300 effects (2 segments + 1 noise each) on 300 fixtures: ~200 KB.
    const packet = buildEffectsBin(Array.from({ length: 300 }, (_, i) => fx(i % 300)), fixtures);
    expect(packet.length).toBeGreaterThan(0xffff);
    expect(payload(packet, TYPE_EFFECTS_BIN).length).toBe(packet.length - ENGINE_FRAME_HEADER);
  });
});

// ── Round trip through the engine ─────────────────────────────────────────────

const corePkg = enginePkgDir('rs-engine-core');

describe.skipIf(!existsSync(join(corePkg, 'rs_engine_core_bg.wasm')))('engine round trip', () => {
  it('parses 0x15 v2 and 0x17 and masks the dimmer', async () => {
    const mod = await import(join(corePkg, 'rs_engine_core.js'));
    await mod.default({ module_or_path: readFileSync(join(corePkg, 'rs_engine_core_bg.wasm')) });
    const engine = new mod.WasmEngine();
    engine.reset_clock(120);
    const fixtures = [fixture('a', 1, 0, [['DIMMER', chaser([200])]])];
    const fx = effect(['a'], {
      motion: { timing: { speed: beats(4), playback: 'loop' }, items: [segment({ end: 0.5 })] },
      // Sparkle parsed but at strength 0 (it would black out between flashes).
      texture: { timing: { speed: beats(4), playback: 'loop' }, items: [texture({ kind: 'sparkle', strengthCurve: [{ pos: 0, value: 0 }] })] },
    });
    expect(engine.dispatch(0x14, buildLayoutBin(fixtures).subarray(5))).toBe(1);
    expect(engine.dispatch(TYPE_CHAN_BIN, buildChannelsBin(fixtures).subarray(5))).toBe(1);
    expect(engine.dispatch(TYPE_EFFECTS_BIN, buildEffectsBin([fx], fixtures).subarray(5))).toBe(1);
    // Beat 0.5 (250 ms at 120 BPM): inside the segment; beat 3: in the gap.
    engine.render(250, 16);
    expect(engine.get_dmx_view()[0]).toBe(200);
    expect(engine.beat_time(500)).toBeCloseTo(1);
    engine.render(1500, 16);
    expect(engine.get_dmx_view()[0]).toBe(0);
    engine.free();
  });
});

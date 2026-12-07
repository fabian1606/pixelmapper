// @vitest-environment node
/**
 * Effects packet 0x17 v8: the texture-feature tail (`effects-texture-wire.ts`)
 * — unit table, sparkle mode, wave shape / offset, arrow — decoded back, and
 * run through the real engine when `rs-engine/core/pkg` is built.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { enginePkgDir } from '~~/scripts/engine-packages';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { ChannelChaserConfig, SpeedConfig } from '~/utils/engine/types';
import type { Effect, Texture } from '~/utils/effects/types';
import { noisePatchSize } from '~/utils/effects/texture-features';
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

/** A texture over the whole section (default: a wave). */
function texture(extra: Partial<Texture> = {}): Texture {
  return { id: 't', start: 0, end: 1, row: 0, kind: 'strobe', anchor: 'progress', strengthCurve: [], params: {}, ...extra };
}

/** An intensity texture effect on `fixtures` (4-beat layers). */
function effect(fixtures: Fixture[], textures: Texture[]): Effect {
  return {
    id: 'fx', category: 'intensity', layer: 'texture', fixtureIds: fixtures.map(f => f.id),
    motion: { timing: { speed: beats(4), playback: 'loop' }, items: [] },
    texture: { timing: { speed: beats(4), playback: 'loop' }, items: textures },
  };
}

/** Decoded v8 tail of the first texture of a one-effect packet (1 type, 1 mask byte, no segments). */
function tailOf(packet: Uint8Array) {
  const r = new Reader(packet.subarray(5));
  expect(r.u8()).toBe(9);
  r.skip(4 + 4 + 1 + 1 + 4 + 1 + 2 * (13 + 1 + 4) + 9); // count, key, types, mask, timings, chaser cycles
  expect(r.u16()).toBe(0); // no segments
  expect(r.u16()).toBe(1);
  r.skip(190); // the texture before the tail
  const head = { unit: r.u8(), mode: r.u8(), shape: r.u8(), offset: r.u8(), hasArrow: r.u8() };
  const arrow = [r.f32(), r.f32(), r.f32(), r.f32()];
  const units = Array.from({ length: r.u32() }, () => ({ id: r.u32(), x: r.f32(), y: r.f32(), phase: r.f32() }));
  const entries = Array.from({ length: r.u32() }, () => [r.u32(), r.u32(), r.u32()]);
  expect(r.pos).toBe(packet.length - 5); // payload fully read
  return { ...head, arrow, units, entries };
}

/** Tail of `t` on `fixtures` (optional sidebar groups). */
function encode(fixtures: Fixture[], t: Texture, groups: { fixtureIds: string[] }[] = []) {
  return tailOf(buildEffectsBin([effect(fixtures, [t])], fixtures, groups));
}

// ── Encoding ─────────────────────────────────────────────────────────────────

describe('buildEffectsBin v8 texture tail', () => {
  it('encodes an old texture as today (pixel, flash, hard, offset from scatter, no arrow, no units)', () => {
    const fixtures = rig([[0.2, 0.5], [0.8, 0.5]]);
    expect(encode(fixtures, texture())).toMatchObject({ unit: 0, mode: 0, shape: 0, offset: 0, hasArrow: 0, arrow: [0, 0, 0, 0], units: [], entries: [] });
    // An old strobe with scatter keeps its random phases.
    expect(encode(fixtures, texture({ params: { scatter: 0.5 } })).offset).toBe(1);
    expect(encode(fixtures, texture({ kind: 'noise', params: { coherence: 0.5 } })).hasArrow).toBe(0);
  });

  it('encodes the sparkle mode, wave shape and offset', () => {
    const fixtures = rig([[0.5, 0.5]]);
    expect(encode(fixtures, texture({ kind: 'sparkle', mode: 'dropout' })).mode).toBe(1);
    expect(encode(fixtures, texture({ shape: 'soft' })).shape).toBe(1);
    expect(encode(fixtures, texture({ shape: 'pump' })).shape).toBe(2);
    // Mode / shape of other kinds are not sent.
    expect(encode(fixtures, texture({ kind: 'noise', mode: 'dropout', shape: 'pump' }))).toMatchObject({ mode: 0, shape: 0, offset: 0 });
  });

  it('sends a stored noise arrow, and the default arrow when only drift is set', () => {
    const fixtures = rig([[0.2, 0.5], [0.8, 0.5]]);
    const stored = encode(fixtures, texture({ kind: 'noise', arrow: { from: { x: 0.1, y: 0.2 }, to: { x: 0.4, y: 0.2 } } }));
    expect(stored.hasArrow).toBe(1);
    expect(stored.arrow.map(v => Math.round(v * 1000) / 1000)).toEqual([0.1, 0.2, 0.4, 0.2]);
    const drift = encode(fixtures, texture({ kind: 'noise', params: { coherence: 1, drift: 0.5 } }));
    expect(drift.hasArrow).toBe(1);
    // From the rig center along +x, today's patch size long.
    expect(drift.arrow[0]).toBeCloseTo(0.5);
    expect(drift.arrow[2]! - drift.arrow[0]!).toBeCloseTo(noisePatchSize(1));
  });

  it('sends the wave direction arrow (default when none is stored)', () => {
    const fixtures = rig([[0.2, 0.5], [0.8, 0.5]]);
    const tail = encode(fixtures, texture({ offset: 'direction' }));
    expect(tail).toMatchObject({ offset: 3, hasArrow: 1 });
    expect(tail.arrow[2]! - tail.arrow[0]!).toBeCloseTo(0.6 * 0.25);
  });

  it('resolves fixture units (whole fixtures, phase by index parity)', () => {
    const fixtures = rig([[0.2, 0.5], [0.8, 0.5]]);
    const tail = encode(fixtures, texture({ unit: 'fixture' }));
    expect(tail.unit).toBe(1);
    expect(tail.units.map(u => [u.x, u.phase])).toEqual([[expect.closeTo(0.2), 0], [expect.closeTo(0.8), 0.5]]);
    expect(tail.entries).toEqual([[0, 0xffffffff, 0], [1, 0xffffffff, 1]]);
  });

  it('resolves group units from the sidebar groups (a fixture in no group is its own unit)', () => {
    const fixtures = rig([[0.2, 0.5], [0.4, 0.5], [0.8, 0.5]]);
    const tail = encode(fixtures, texture({ kind: 'noise', unit: 'group' }), [{ fixtureIds: ['f0', 'f1'] }]);
    expect(tail.units).toHaveLength(2);
    expect(tail.units[0]!.x).toBeCloseTo(0.3);
    expect(tail.entries).toEqual([[0, 0xffffffff, 0], [1, 0xffffffff, 0], [2, 0xffffffff, 1]]);
  });

  it('resolves all and cells units', () => {
    const fixtures = rig([[0.1, 0.5], [0.3, 0.5], [0.9, 0.5]]);
    const all = encode(fixtures, texture({ kind: 'sparkle', unit: 'all' }));
    expect(all.units).toHaveLength(1);
    expect(all.units[0]!.x).toBeCloseTo(0.5);
    expect(all.entries.map(e => e[2])).toEqual([0, 0, 0]);
    // Squares of 0.5 from 0: the first two heads share a cell, the third is in the next.
    const cells = encode(fixtures, texture({ unit: 'cells', cells: { shape: 'squares', origin: { x: 0, y: 0 }, size: 0.5 }, offset: 'alternate' }));
    expect(cells.unit).toBe(4);
    expect(cells.entries).toEqual([[0, 0, 0], [1, 0, 0], [2, 0, 1]]);
    // Cells (0, 1) and (1, 1): checker parity 1 and 0.
    expect(cells.units.map(u => u.phase)).toEqual([0.5, 0]);
    expect(cells.units[0]!.x).toBeCloseTo(0.25);
  });

  it('sends per-head phases for an alternating wave without a unit', () => {
    const fixtures = rig([[0.2, 0.5], [0.4, 0.5], [0.6, 0.5]]);
    const tail = encode(fixtures, texture({ offset: 'alternate' }));
    expect(tail.unit).toBe(0);
    expect(tail.units.map(u => u.phase)).toEqual([0, 0.5, 0]);
    expect(tail.entries).toEqual([[0, 0, 0], [1, 0, 1], [2, 0, 2]]);
  });
});

// ── Round trip through the engine ────────────────────────────────────────────

const corePkg = enginePkgDir('rs-engine-core');

describe.skipIf(!existsSync(join(corePkg, 'rs_engine_core_bg.wasm')))('engine round trip v8 textures', () => {
  /** Loads the engine with `fixtures` and `fx`, returns a renderer of DMX values at a beat. */
  async function engineWith(fixtures: Fixture[], fx: Effect, groups: { fixtureIds: string[] }[] = []) {
    const mod = await import(join(corePkg, 'rs_engine_core.js'));
    await mod.default({ module_or_path: readFileSync(join(corePkg, 'rs_engine_core_bg.wasm')) });
    const engine = new mod.WasmEngine();
    engine.reset_clock(120);
    expect(engine.dispatch(0x14, buildLayoutBin(fixtures).subarray(5))).toBe(fixtures.length);
    expect(engine.dispatch(TYPE_CHAN_BIN, buildChannelsBin(fixtures).subarray(5))).toBeGreaterThan(0);
    expect(engine.dispatch(TYPE_EFFECTS_BIN, buildEffectsBin([fx], fixtures, groups).subarray(5))).toBe(1);
    return {
      at(beat: number): number[] {
        engine.render(beat * 500, 16);
        return [...engine.get_dmx_view().slice(0, fixtures.length)];
      },
      free: () => engine.free(),
    };
  }

  it('unit all: every fixture shows the same sparkle', async () => {
    const fixtures = rig([[0.1, 0.5], [0.5, 0.5], [0.9, 0.5]]);
    const e = await engineWith(fixtures, effect(fixtures, [texture({ kind: 'sparkle', unit: 'all', params: { density: 0.8, decay: 0.5 } })]));
    for (const b of [0.3, 0.9, 1.7, 2.6, 3.4]) {
      const v = e.at(b);
      expect(new Set(v).size).toBe(1);
    }
    e.free();
  });

  it('unit group: fixtures of one group share a noise value', async () => {
    const fixtures = rig([[0.1, 0.5], [0.5, 0.5], [0.9, 0.5]]);
    const fx = effect(fixtures, [texture({ kind: 'noise', unit: 'group', params: { hardness: 1 } })]);
    const e = await engineWith(fixtures, fx, [{ fixtureIds: ['f0', 'f2'] }]);
    let differs = false;
    for (const b of [0.3, 0.9, 1.7, 2.6]) {
      const [a, m, c] = e.at(b);
      expect(a).toBe(c);
      if (a !== m) differs = true;
    }
    expect(differs).toBe(true);
    e.free();
  });

  it('wave alternate on fixtures: neighbours in antiphase', async () => {
    const fixtures = rig([[0.2, 0.5], [0.8, 0.5]]);
    const fx = effect(fixtures, [texture({ unit: 'fixture', offset: 'alternate', params: { rate: 1, flash: 0.5 } })]);
    const e = await engineWith(fixtures, fx);
    expect(e.at(0.25)).toEqual([200, 0]);
    expect(e.at(0.75)).toEqual([0, 200]);
    e.free();
  });

  it('wave soft shape; an old strobe is unchanged', async () => {
    const fixtures = rig([[0.5, 0.5]]);
    // Soft: full on the beat, half at a quarter period.
    const soft = await engineWith(fixtures, effect(fixtures, [texture({ shape: 'soft', params: { rate: 1 } })]));
    expect(soft.at(0)[0]).toBe(200);
    expect(soft.at(0.25)[0]).toBeCloseTo(100, -1);
    soft.free();
    // Old strobe: flash 0.3 of a 1/4-beat period.
    const old = await engineWith(fixtures, effect(fixtures, [texture({ params: { flash: 0.3 } })]));
    expect(old.at(1.05)[0]).toBe(200);
    expect(old.at(1.15)[0]).toBe(0);
    old.free();
  });

  it('wave direction: lines travel along the arrow', async () => {
    // Two fixtures half a wavelength apart along the arrow.
    const fixtures = rig([[0.2, 0.5], [0.45, 0.5]]);
    const arrow = { from: { x: 0.2, y: 0.5 }, to: { x: 0.7, y: 0.5 } };
    const e = await engineWith(fixtures, effect(fixtures, [texture({ offset: 'direction', arrow, params: { rate: 1, flash: 0.5 } })]));
    expect(e.at(0.25)).toEqual([200, 0]);
    expect(e.at(0.75)).toEqual([0, 200]);
    e.free();
  });
});

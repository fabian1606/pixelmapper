// @vitest-environment node
/**
 * Effects packet 0x17 v2 (effect-editor Phase 5): spot width, pattern ranks
 * folded by `every`, texture area and sparkle / strobe params, decoded back
 * and run through the real engine when `rs-engine/core/pkg` is built.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { enginePkgDir } from '~~/scripts/engine-packages';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { ChannelChaserConfig, SpeedConfig } from '~/utils/engine/types';
import type { Effect, MotionSegment, Texture } from '~/utils/effects/types';
import {
  buildChannelsBin, buildEffectsBin, buildLayoutBin, effectiveFront, TYPE_CHAN_BIN, TYPE_EFFECTS_BIN,
} from './binary-encoder';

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

/** Dimmer fixtures at (x, y) with heights z (view faces: stacked rigs). */
function rig3(points: [number, number, number][]): Fixture[] {
  return rig(points.map(([x, y]) => [x, y])).map((f, i) => ({ ...f, positionZ: points[i]![2] }) as Fixture);
}

/** A segment over the whole motion with a hold-only envelope. */
function segment(extra: Partial<MotionSegment> = {}): MotionSegment {
  return {
    id: 's', start: 0, end: 1, row: 0, kind: 'travel', origin: { x: 0, y: 0.5 }, target: { x: 1, y: 0.5 },
    front: 'band', envelope: { attack: 0, hold: 1, release: 0, gap: 0, repeat: 1 }, easing: 'linear', strength: 1,
    ...extra,
  };
}

/** A texture over the whole section. */
function texture(extra: Partial<Texture> = {}): Texture {
  return { id: 't', start: 0, end: 1, row: 0, kind: 'strobe', anchor: 'progress', strengthCurve: [], params: {}, ...extra };
}

/** An intensity effect on `fixtures` (4-beat layers). */
function effect(fixtures: Fixture[], segments: MotionSegment[], textures: Texture[] = []): Effect {
  return {
    id: 'fx', category: 'intensity', layer: 'motion', fixtureIds: fixtures.map(f => f.id),
    motion: { timing: { speed: beats(4), playback: 'loop' }, items: segments },
    texture: { timing: { speed: beats(4), playback: 'loop' }, items: textures },
  };
}

/** Reader positioned at the first segment of a one-effect packet (1 type, 1 mask byte). */
function atSegments(packet: Uint8Array): Reader {
  const r = new Reader(packet.subarray(5));
  expect(r.u8()).toBe(9); // packet version
  r.skip(4 + 4 + 1 + 1 + 4 + 1 + 2 * (13 + 1 + 4) + 9); // count, key, types, mask, timings, chaser cycles
  return r;
}

// ── Encoding ─────────────────────────────────────────────────────────────────

describe('buildEffectsBin v5', () => {
  it('derives the spot front from the width', () => {
    expect(effectiveFront(segment({ width: 0.2 }))).toBe('spot');
    expect(effectiveFront(segment({ kind: 'rotate', width: 0.2 }))).toBe('spot');
    expect(effectiveFront(segment({ kind: 'expand', front: 'ring', width: 0.2 }))).toBe('ring');
    expect(effectiveFront(segment({ front: 'spot' }))).toBe('band');
    const fixtures = rig([[0, 0.5]]);
    const r = atSegments(buildEffectsBin([effect(fixtures, [segment({ width: 0.2 })])], fixtures));
    expect(r.u16()).toBe(1);
    r.skip(8 + 1 + 3); // start, end, view, blend, row
    expect([r.u8(), r.u8()]).toEqual([0, 2]); // travel, spot
    r.skip(20);
    expect(r.f32()).toBeCloseTo(0.2);
  });

  it('sends folded pattern ranks by layout index (whole fixtures: head 0xFFFFFFFF)', () => {
    const fixtures = rig([[0.9, 0.5], [0.1, 0.5], [0.5, 0.5]]);
    const seg = segment({ kind: 'pattern', pattern: { unit: 'fixture', order: 'drawn', fold: 2, line: { from: { x: 0, y: 0.5 }, to: { x: 1, y: 0.5 } } } });
    const r = atSegments(buildEffectsBin([effect(fixtures, [seg])], fixtures));
    r.skip(2 + 4 + 4 + 1 + 3 + 2 + 20 + 4 + 16 + 2 + 1 + 4);
    expect([r.u8(), r.u8()]).toEqual([0, 2]); // drawn, fold every 2
    expect(r.u32()).toBe(2); // rank count
    const n = r.u32();
    const ranks: Record<number, number> = {};
    for (let i = 0; i < n; i++) {
      const index = r.u32();
      expect(r.u32()).toBe(0xffffffff); // every head of the fixture
      ranks[index] = r.u32();
    }
    // Order by x: f1 (0.1) → 0, f2 (0.5) → 1, f0 (0.9) → 2 → folded 0.
    expect(ranks).toEqual({ 0: 0, 1: 0, 2: 1 });
  });

  it('sends head ranks (beam index) for the head and space units', () => {
    const fixtures = rig([[0.1, 0.5], [0.3, 0.5]]);
    const seg = segment({ kind: 'pattern', pattern: { unit: 'space', shape: 'stripes', cell: 0.15, order: 'drawn', fold: 1, line: { from: { x: 0, y: 0.5 }, to: { x: 1, y: 0.5 } } } });
    const r = atSegments(buildEffectsBin([effect(fixtures, [seg])], fixtures));
    r.skip(2 + 4 + 4 + 1 + 3 + 2 + 20 + 4 + 16 + 2 + 1 + 4);
    r.skip(2); // order, fold
    expect(r.u32()).toBe(2); // stripes 0 and 1 (x 0.1 → cell 0, x 0.3 → cell 2, compacted)
    const n = r.u32();
    const entries = Array.from({ length: n }, () => [r.u32(), r.u32(), r.u32()]);
    expect(entries).toEqual([[0, 0, 0], [1, 0, 1]]);
  });

  it('sends the area and the sparkle / strobe params', () => {
    const fixtures = rig([[0, 0.5]]);
    const tex = texture({ anchor: 'space', area: { center: { x: 0.3, y: 0.4 }, size: { x: 0.2, y: 0.1 } }, params: { rate: 0.5, flash: 0.1 } });
    const r = atSegments(buildEffectsBin([effect(fixtures, [], [tex])], fixtures));
    expect(r.u16()).toBe(0); // no segments
    expect(r.u16()).toBe(1);
    r.skip(8 + 1 + 3); // start, end, view, blend, row
    expect([r.u8(), r.u8()]).toEqual([2, 2]); // strobe, space
    expect([r.f32(), r.f32(), r.f32(), r.f32()].map(v => Math.round(v * 100) / 100)).toEqual([0.3, 0.4, 0.2, 0.1]);
    r.skip(32 * 4);
    expect([r.f32(), r.f32(), r.f32()].map(v => Math.round(v * 100) / 100)).toEqual([0.5, 0.1, 0]);
  });
});

// ── View faces (view faces plan, Phase 5) ────────────────────────────────────

describe('buildEffectsBin v5 view faces (per element)', () => {
  it('writes a view face byte per segment and per texture (missing = top)', () => {
    const fixtures = rig([[0, 0.5]]);
    const views = ['top', 'front', 'left', undefined] as const;
    const segs = views.map(view => segment({ view }));
    const texs = views.map(view => texture({ view }));
    const packet = buildEffectsBin([effect(fixtures, segs, texs)], fixtures);
    const r = atSegments(packet);
    // Segments: 104 bytes each without ranks, origins or curve (71 + the 33-byte motion tail); the view byte follows start/end.
    expect(r.u16()).toBe(4);
    const segIds = views.map(() => {
      r.skip(8);
      const id = r.u8();
      r.skip(104 - 9);
      return id;
    });
    expect(segIds).toEqual([0, 2, 4, 0]);
    // Textures: 219 bytes each (190 + the 29-byte texture tail without units).
    expect(r.u16()).toBe(4);
    const texIds = views.map(() => {
      r.skip(8);
      const id = r.u8();
      r.skip(219 - 9);
      return id;
    });
    expect(texIds).toEqual([0, 2, 4, 0]);
    expect(r.pos).toBe(packet.length - 5); // payload fully read
  });

  it('orders pattern heads on the segment face (front: by height)', () => {
    // Three fixtures at one spot on the floor plan, heights 0, 0.4, 0.2.
    const fixtures = rig3([[0.5, 0.5, 0], [0.5, 0.5, 0.4], [0.5, 0.5, 0.2]]);
    // Front canvas: v = −z; the line runs from the top (v −0.5) to the floor.
    const seg = segment({ view: 'front', kind: 'pattern', pattern: { unit: 'fixture', order: 'drawn', fold: 1, line: { from: { x: 0.5, y: -0.5 }, to: { x: 0.5, y: 0 } } } });
    const r = atSegments(buildEffectsBin([effect(fixtures, [seg])], fixtures));
    r.skip(2 + 4 + 4 + 1 + 3 + 2 + 20 + 4 + 16 + 2 + 1 + 4 + 2);
    expect(r.u32()).toBe(3); // rank count
    const n = r.u32();
    const ranks: Record<number, number> = {};
    for (let i = 0; i < n; i++) {
      const index = r.u32();
      r.u32();
      ranks[index] = r.u32();
    }
    // Highest first: f1 (0.4) → 0, f2 (0.2) → 1, f0 (floor) → 2.
    expect(ranks).toEqual({ 1: 0, 2: 1, 0: 2 });
  });

  it('ranks each pattern segment on its own face', () => {
    // Same fixtures, two pattern segments: top (all at one point → one
    // rank... by drawn line along x) and front (by height).
    const fixtures = rig3([[0.5, 0.5, 0], [0.5, 0.5, 0.4], [0.5, 0.5, 0.2]]);
    const line = { from: { x: 0.5, y: -0.5 }, to: { x: 0.5, y: 0 } };
    const front = segment({ view: 'front', kind: 'pattern', pattern: { unit: 'fixture', order: 'drawn', fold: 1, line } });
    const top = segment({ kind: 'pattern', pattern: { unit: 'fixture', order: 'drawn', fold: 1, line } });
    const ranksOf = (r: Reader) => {
      r.skip(8);
      const view = r.u8();
      r.skip(3 + 2 + 20 + 4 + 16 + 2 + 1 + 4 + 2);
      r.u32();
      const n = r.u32();
      const ranks: Record<number, number> = {};
      for (let i = 0; i < n; i++) {
        const index = r.u32();
        r.u32();
        ranks[index] = r.u32();
      }
      r.skip(33); // v7 tail (no origins, no curve)
      return { view, ranks };
    };
    const r = atSegments(buildEffectsBin([effect(fixtures, [top, front])], fixtures));
    expect(r.u16()).toBe(2);
    const a = ranksOf(r);
    const b = ranksOf(r);
    expect([a.view, b.view]).toEqual([0, 2]);
    // Front: by height; top: every fixture at the same point.
    expect(b.ranks).toEqual({ 1: 0, 2: 1, 0: 2 });
    expect(a.ranks).not.toEqual(b.ranks);
  });
});

// ── Element blend modes (0x17 v6) ────────────────────────────────────────────

describe('buildEffectsBin v6 element blend', () => {
  it('writes blend and row after the view byte (defaults: motion add, texture multiply)', () => {
    const fixtures = rig([[0.5, 0.5]]);
    const segs = [segment({ id: 'a', row: 0, blend: 'multiply' }), segment({ id: 'b', row: 2 })];
    // `add` is no texture choice: falls back to the texture default.
    const texs = [texture({ id: 'x', row: 1, blend: 'override' }), texture({ id: 'y', row: 0, blend: 'add' })];
    const r = atSegments(buildEffectsBin([effect(fixtures, segs, texs)], fixtures));
    expect(r.u16()).toBe(2);
    const segWire = segs.map(() => {
      r.skip(9);
      const wire = [r.u8(), r.u16()];
      r.skip(104 - 12);
      return wire;
    });
    expect(segWire).toEqual([[1, 0], [0, 2]]);
    expect(r.u16()).toBe(2);
    const texWire = texs.map(() => {
      r.skip(9);
      const wire = [r.u8(), r.u16()];
      r.skip(219 - 12);
      return wire;
    });
    expect(texWire).toEqual([[5, 1], [1, 0]]);
  });
});

// ── Round trip through the engine ────────────────────────────────────────────

const corePkg = enginePkgDir('rs-engine-core');

describe.skipIf(!existsSync(join(corePkg, 'rs_engine_core_bg.wasm')))('engine round trip v2', () => {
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

  it('renders a spot: only fixtures near the arrow light', async () => {
    const fixtures = rig([[0.5, 0.5], [0.5, 0.9]]);
    const e = await engineWith(fixtures, effect(fixtures, [segment({ width: 0.2 })]));
    expect(e.at(2)).toEqual([200, 0]);
    e.free();
  });

  it('renders a pattern 1-2-1-2', async () => {
    const fixtures = rig([[0.1, 0.5], [0.3, 0.5], [0.5, 0.5], [0.7, 0.5]]);
    const seg = segment({
      kind: 'pattern',
      envelope: { attack: 0, hold: 0.5, release: 0, gap: 0.5, repeat: 1 },
      pattern: { unit: 'fixture', order: 'patch', fold: 2 },
    });
    const e = await engineWith(fixtures, effect(fixtures, [seg]));
    expect(e.at(1)).toEqual([200, 0, 200, 0]);
    expect(e.at(3)).toEqual([0, 200, 0, 200]);
    e.free();
  });

  it('renders a front-face spot by height', async () => {
    // Two fixtures at one floor spot, at z 0 and z 0.4; the front spot runs
    // left → right along v = −0.4 (the upper fixture's height).
    const fixtures = rig3([[0.5, 0.5, 0], [0.5, 0.5, 0.4]]);
    const seg = segment({ view: 'front', origin: { x: 0, y: -0.4 }, target: { x: 1, y: -0.4 }, width: 0.2 });
    const e = await engineWith(fixtures, effect(fixtures, [seg]));
    expect(e.at(2)).toEqual([0, 200]);
    e.free();
  });

  it('limits a texture to its area', async () => {
    const fixtures = rig([[0.2, 0.5], [0.8, 0.5]]);
    // Strobe with flash 0 = always off: blacks out wherever it applies.
    const tex = texture({ anchor: 'space', area: { center: { x: 0.2, y: 0.5 }, size: { x: 0.2, y: 0.2 } }, params: { flash: 0 } });
    const e = await engineWith(fixtures, effect(fixtures, [], [tex]));
    expect(e.at(1)).toEqual([0, 200]);
    e.free();
  });

  it('masks and cuts out the row below with a pattern on top', async () => {
    const fixtures = rig([[0.1, 0.5], [0.3, 0.5], [0.5, 0.5], [0.7, 0.5]]);
    // Row 1: every fixture lit all the time.
    const base = segment({ id: 'base', row: 1, kind: 'pattern', pattern: { unit: 'fixture', order: 'patch', fold: 1 } });
    // Row 0: 1-2-1-2, first half of every round lit.
    const top = (blend?: MotionSegment['blend']) => segment({
      id: 'top', row: 0, blend, kind: 'pattern',
      envelope: { attack: 0, hold: 0.5, release: 0, gap: 0.5, repeat: 1 },
      pattern: { unit: 'fixture', order: 'patch', fold: 2 },
    });
    const add = await engineWith(fixtures, effect(fixtures, [top(), base]));
    expect(add.at(1)).toEqual([200, 200, 200, 200]);
    add.free();
    const mask = await engineWith(fixtures, effect(fixtures, [top('multiply'), base]));
    expect(mask.at(1)).toEqual([200, 0, 200, 0]);
    mask.free();
    const cut = await engineWith(fixtures, effect(fixtures, [top('subtract'), base]));
    expect(cut.at(1)).toEqual([0, 200, 0, 200]);
    cut.free();
  });
});

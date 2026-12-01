// @vitest-environment node
/**
 * Edit deltas (ABI 12): the layout delta 0x1C carries, per listed fixture,
 * exactly the x/y/z bytes the full layout packet 0x14 writes for its
 * channels; the channels delta 0x1B is the 0x15 encoding under another
 * frame type. Through the WASM engine: a delta to new positions renders
 * like a full layout with those positions, and a mismatching delta is
 * rejected.
 */
import { describe, expect, it } from 'vitest';
import type { Fixture } from '~/utils/engine/core/fixture';
import { bar, beats, chaser, movingHead, par, at } from '~/utils/engine/golden/rig';
import { coreReady, loadCore } from '~/utils/engine/golden/replay';
import {
  buildChannelsBin, buildEffectsBin, buildLayoutBin, buildLayoutDeltaBin, ENGINE_FRAME_HEADER,
  TYPE_CHAN_BIN, TYPE_CHAN_DELTA, TYPE_EFFECTS_BIN, TYPE_LAYOUT_BIN, TYPE_LAYOUT_DELTA,
} from './binary-encoder';
import { effectScenarios } from '~/utils/engine/golden/scenarios-effects';
import { effectRig, FX_ALL, fx, seg, tex } from '~/utils/engine/golden/effect-builders';

/** Fixtures with rotation, tilt, multi-head beams and a single-head par. */
function rig(shift = 0): Fixture[] {
  const playing = chaser([30, 255, 140], beats(0.5), beats(0.25));
  return [
    bar('bar', 1, { x: 0.2 + shift, y: 0.3, rotation: 30, z: 0.1 }, 8, 0.4, ['RED', 'GREEN', 'BLUE'], { RED: playing, GREEN: at(200), BLUE: at(255) }),
    par('par', 40, { x: 0.6, y: 0.5 - shift, z: 0.2 }, ['DIMMER', 'RED', 'GREEN', 'BLUE'], { DIMMER: playing, RED: at(255), GREEN: at(128) }),
    movingHead('mh', 60, { x: 0.8, y: 0.2, tiltX: 20 + shift * 100, rollZ: 10 }, true, { pan: at(10), tilt: at(20), dimmer: playing }),
    bar('bar2', 80, { x: 0.3, y: 0.8 + shift, rotation: -15, tiltX: 30 }, 5, 0.3, ['RED', 'GREEN', 'BLUE'], { GREEN: playing, BLUE: at(255) }),
  ];
}

/** x/y/z bytes of every channel of every fixture in a full layout packet (by group index). */
function layoutXyz(packet: Uint8Array): Map<number, Uint8Array[]> {
  const v = new DataView(packet.buffer, packet.byteOffset + ENGINE_FRAME_HEADER);
  const out = new Map<number, Uint8Array[]>();
  let p = 4;
  const fixtures = v.getUint32(p, true);
  p += 4;
  for (let f = 0; f < fixtures; f++) {
    const group = v.getUint32(p, true);
    const n = v.getUint32(p + 8, true);
    p += 12;
    const list: Uint8Array[] = [];
    for (let c = 0; c < n; c++) {
      // dmx u32, type u8, then x/y/z f32 × 3 (32 bytes per channel).
      list.push(new Uint8Array(v.buffer, v.byteOffset + p + 5, 12));
      p += 32;
    }
    out.set(group, list);
  }
  return out;
}

describe('buildLayoutDeltaBin', () => {
  it('writes the layout packet\'s x/y/z bytes of the listed fixtures', () => {
    const fixtures = [...rig(), ...effectScenarios().scenarios.flatMap(s => s.state.fixtures ?? [])];
    const full = layoutXyz(buildLayoutBin(fixtures));
    const groups = [3, 0, 2, fixtures.length - 1];
    const packet = buildLayoutDeltaBin(fixtures, groups);
    const v = new DataView(packet.buffer, packet.byteOffset);
    expect(v.getUint8(0)).toBe(TYPE_LAYOUT_DELTA);
    expect(v.getUint32(1, true)).toBe(packet.length - ENGINE_FRAME_HEADER);
    let p = ENGINE_FRAME_HEADER;
    expect(v.getUint32(p, true)).toBe(groups.length);
    p += 4;
    for (const g of groups) {
      expect(v.getUint32(p, true)).toBe(g);
      const n = v.getUint32(p + 4, true);
      p += 8;
      expect(n).toBe(fixtures[g]!.channels.length);
      const expected = full.get(g)!;
      for (let c = 0; c < n; c++) {
        expect(Array.from(packet.subarray(p, p + 12))).toEqual(Array.from(expected[c]!));
        p += 12;
      }
    }
    expect(p).toBe(packet.length);
  });

  it('throws for a group index without fixture', () => {
    expect(() => buildLayoutDeltaBin(rig(), [9])).toThrow(RangeError);
  });
});

describe('buildChannelsBin delta frame', () => {
  it('is the full encoding under TYPE_CHAN_DELTA', () => {
    const fixtures = rig();
    const full = buildChannelsBin(fixtures);
    const delta = buildChannelsBin(fixtures, TYPE_CHAN_DELTA);
    expect(full[0]).toBe(TYPE_CHAN_BIN);
    expect(delta[0]).toBe(TYPE_CHAN_DELTA);
    expect(Array.from(delta.subarray(1))).toEqual(Array.from(full.subarray(1)));
  });
});

describe.skipIf(!coreReady)('layout delta in the WASM engine', () => {
  it('renders like a full layout with the new positions', async () => {
    const core = await loadCore();
    // Travel band + noise on every fixture of the effect rig (both depend on positions).
    const effects = [fx('travel', 'intensity', FX_ALL, { motion: [seg('travel')], texture: [tex('noise')] })];
    /** The effect rig, with four fixtures moved / turned / lifted by `d`. */
    const effectRigAt = (d: number): Fixture[] => {
      const f = effectRig();
      f[0]!.fixturePosition = { x: 0.5 + d, y: 0.2 };
      f[1]!.rotation = 90 + 100 * d;
      f[2]!.positionZ = d;
      f[7]!.fixturePosition = { x: 0.35, y: 0.35 + d };
      return f;
    };
    const moves = [0, 1, 2, 7];
    const render = (fixtures: Fixture[], moveTo?: Fixture[]) => {
      const engine = new core.WasmEngine();
      try {
        engine.reset_clock(120);
        expect(engine.dispatch(TYPE_LAYOUT_BIN, buildLayoutBin(fixtures).subarray(5))).toBe(fixtures.length);
        expect(engine.dispatch(TYPE_CHAN_BIN, buildChannelsBin(fixtures).subarray(5))).toBeGreaterThan(0);
        expect(engine.dispatch(TYPE_EFFECTS_BIN, buildEffectsBin(effects, fixtures).subarray(5))).toBeGreaterThanOrEqual(0);
        engine.render(0, 16);
        if (moveTo) {
          // A wrong channel count is rejected; the real delta is applied.
          const bad = buildLayoutDeltaBin(moveTo, [1]).slice(5);
          new DataView(bad.buffer).setUint32(8, 99, true);
          expect(engine.dispatch(TYPE_LAYOUT_DELTA, bad)).toBe(-1);
          expect(engine.dispatch(TYPE_LAYOUT_DELTA, buildLayoutDeltaBin(moveTo, moves).subarray(5))).toBe(moves.length);
        }
        return [250, 900, 1700, 2600].map((t) => {
          engine.render(t, 16);
          return Array.from(engine.get_dmx_view().slice(0, 128));
        });
      }
      finally {
        engine.free();
      }
    };
    const moved = render(effectRigAt(0), effectRigAt(0.1));
    expect(moved).toEqual(render(effectRigAt(0.1)));
    // The positions matter for these frames (the test is not vacuous).
    expect(moved).not.toEqual(render(effectRigAt(0)));
  });
});

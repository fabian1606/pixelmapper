// @vitest-environment node
/**
 * Intensity layer: which slots master / group dimmers scale, the map /
 * factors packets (ABI 12), and their equivalence with the former explicit
 * `(slot, factor)` list — in TS and through the real WASM engine.
 */
import { describe, expect, it } from 'vitest';
import type { Fixture } from '~/utils/engine/core/fixture';
import { buildChannelsBin, buildLayoutBin, TYPE_CHAN_BIN, TYPE_INTENSITY_BIN, TYPE_INTENSITY_FACTORS, TYPE_LAYOUT_BIN } from '~/utils/connectors/binary-encoder';
import { buildIntensityMap, encodeIntensityFactors, intensitySlots, type GroupLevel } from './intensity';
import { at, bar, chaser, par, beats } from './golden/rig';
import { coreReady, loadCore } from './golden/replay';

/** Minimal fixture with the given channel roles at consecutive offsets. */
function fixture(id: string | number, startAddress: number, roles: string[]): Fixture {
  return {
    id,
    startAddress,
    channels: roles.map((role, addressOffset) => ({ role, addressOffset })),
  } as unknown as Fixture;
}

/** The former host list (pre ABI 12), kept here as the reference. */
function referenceEntries(fixtures: readonly Fixture[], master: number, groups: Iterable<GroupLevel>): [number, number][] {
  const perFixture = new Map<string | number, number>();
  for (const g of groups) {
    if (g.level >= 1) continue;
    for (const id of g.fixtureIds) perFixture.set(id, (perFixture.get(id) ?? 1) * Math.max(0, g.level));
  }
  const entries: [number, number][] = [];
  for (const f of fixtures) {
    const factor = Math.max(0, master) * (perFixture.get(f.id) ?? 1);
    if (factor >= 1) continue;
    for (const slot of intensitySlots(f)) entries.push([slot, factor]);
  }
  return entries;
}

/** Map + factors expanded like the engine does (`IntensityClasses::entries_into`, before the clamp). */
function expand(map: Uint8Array, factors: Uint8Array): [number, number][] {
  const m = new DataView(map.buffer, map.byteOffset, map.byteLength);
  const f = new DataView(factors.buffer, factors.byteOffset, factors.byteLength);
  const out: [number, number][] = [];
  for (let i = 0; i < m.getUint32(4, true); i++) {
    const cls = m.getUint32(12 + i * 8, true);
    if (cls >= f.getUint32(0, true)) continue;
    const factor = f.getFloat32(4 + cls * 4, true);
    if (factor >= 1) continue;
    out.push([m.getUint32(8 + i * 8, true), factor]);
  }
  return out;
}

/** Deterministic PRNG (mulberry32). */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A random level: often full or off, sometimes outside 0..1 or NaN. */
function level(r: () => number): number {
  const k = r();
  if (k < 0.2) return 1;
  if (k < 0.3) return 0;
  if (k < 0.33) return 1.5;
  if (k < 0.36) return -0.5;
  if (k < 0.38) return Number.NaN;
  return r();
}

/** Random groups over `ids`: overlaps, duplicate members, unknown ids. */
function randomGroups(r: () => number, ids: (string | number)[]): Map<string, GroupLevel> {
  const groups = new Map<string, GroupLevel>();
  const n = 1 + Math.floor(r() * 5);
  for (let g = 0; g < n; g++) {
    const members = ids.filter(() => r() < 0.4);
    if (r() < 0.3 && members.length > 0) members.push(members[0]!); // listed twice
    if (r() < 0.2) members.push('ghost');
    groups.set(`group:${g}`, { fixtureIds: members, level: level(r) });
  }
  return groups;
}

/** Map + factors payloads of `groups` at `master`. */
function packets(fixtures: readonly Fixture[], master: number, groups: Map<string, GroupLevel>) {
  const { payload, classes } = buildIntensityMap(fixtures, [...groups].map(([key, g]) => ({ key, fixtureIds: g.fixtureIds })));
  return { map: payload, factors: encodeIntensityFactors(classes, master, groups), classes };
}

describe('intensitySlots', () => {
  it('uses only the DIMMER channel when the fixture has one', () => {
    expect(intensitySlots(fixture('a', 1, ['COLOR', 'COLOR', 'COLOR', 'DIMMER']))).toEqual([3]);
  });

  it('uses the COLOR channels of RGB-only fixtures', () => {
    expect(intensitySlots(fixture('a', 11, ['COLOR', 'COLOR', 'COLOR', 'NONE']))).toEqual([10, 11, 12]);
  });
});

describe('buildIntensityMap', () => {
  const bar3 = fixture('bar', 1, ['COLOR', 'COLOR', 'COLOR']);
  const spot = fixture('spot', 4, ['DIMMER', 'COLOR']);
  const free = fixture('free', 6, ['DIMMER']);

  it('lists every slot with its class: u32 classCount; u32 count; { u32 dmx; u32 class }', () => {
    const groups = [{ key: 'a', fixtureIds: ['spot'] }, { key: 'b', fixtureIds: ['spot', 'bar'] }];
    const { payload, classes } = buildIntensityMap([bar3, spot, free], groups);
    expect(classes).toEqual([[], ['b'], ['a', 'b']]);
    const v = new DataView(payload.buffer);
    expect(v.getUint32(0, true)).toBe(3);
    expect(v.getUint32(4, true)).toBe(5);
    const entries = Array.from({ length: 5 }, (_, i) => [v.getUint32(8 + i * 8, true), v.getUint32(12 + i * 8, true)]);
    expect(entries).toEqual([[0, 1], [1, 1], [2, 1], [3, 2], [5, 0]]);
  });
});

describe('encodeIntensityFactors', () => {
  it('writes master × the levels below full of each class', () => {
    const levels = new Map<string, GroupLevel>([['a', { fixtureIds: [], level: 0.5 }], ['b', { fixtureIds: [], level: 1 }]]);
    const v = new DataView(encodeIntensityFactors([[], ['b'], ['a', 'b'], ['a', 'a']], 0.8, levels).buffer);
    expect(v.getUint32(0, true)).toBe(4);
    expect([1, 2, 3, 4].map(i => v.getFloat32(i * 4, true))).toEqual([0.8, 0.8, 0.4, 0.2].map(Math.fround));
  });
});

describe('map + factors vs the former explicit list', () => {
  it('expand to the same list for random groups, overlaps and levels', () => {
    const r = rng(7);
    for (let run = 0; run < 300; run++) {
      const fixtures = Array.from({ length: 1 + Math.floor(r() * 12) }, (_, i) =>
        fixture(r() < 0.1 ? i : `f${i}`, 1 + i * 6, r() < 0.5 ? ['DIMMER', 'COLOR', 'COLOR'] : ['COLOR', 'COLOR', 'COLOR', 'NONE']));
      const groups = randomGroups(r, fixtures.map(f => f.id));
      const master = r() < 0.3 ? 1 : level(r);
      const { map, factors } = packets(fixtures, master, groups);
      // The engine skips f32 factors ≥ 1; the former list skipped double
      // factors ≥ 1 and sent the rest as f32 (a factor rounding up to 1.0
      // multiplies by exactly 1, so the output is the same either way).
      const reference = referenceEntries(fixtures, master, groups.values())
        .map(([slot, f]) => [slot, Math.fround(f)] as [number, number])
        .filter(([, f]) => !(f >= 1));
      expect(expand(map, factors)).toEqual(reference);
    }
  });

  it.skipIf(!coreReady)('render the same DMX in the WASM engine', async () => {
    const core = await loadCore();
    const r = rng(11);
    const playing = chaser([40, 255, 120], beats(0.5), beats(0.25));
    for (let run = 0; run < 40; run++) {
      const fixtures: Fixture[] = [
        bar('bar1', 1, { x: 0.2, y: 0.2 }, 4, 0.3, ['RED', 'GREEN', 'BLUE'], { RED: playing, GREEN: at(200), BLUE: at(90) }),
        par('par1', 20, { x: 0.5, y: 0.5 }, ['DIMMER', 'RED', 'GREEN', 'BLUE'], { DIMMER: playing, RED: at(255) }),
        par('par2', 30, { x: 0.7, y: 0.6 }, ['RED', 'GREEN', 'BLUE', 'WHITE'], { RED: at(230), WHITE: playing }),
        bar('bar2', 40, { x: 0.4, y: 0.8 }, 3, 0.2, ['RED', 'GREEN', 'BLUE'], { GREEN: playing, BLUE: at(255) }),
      ];
      const groups = randomGroups(r, fixtures.map(f => f.id));
      const master = r() < 0.3 ? 1 : level(r);
      const { map, factors } = packets(fixtures, master, groups);
      // The former list as a map with one class per entry (same engine path).
      const reference = referenceEntries(fixtures, master, groups.values());
      const listMap = new DataView(new ArrayBuffer(8 + reference.length * 8));
      const listFactors = new DataView(new ArrayBuffer(4 + reference.length * 4));
      listMap.setUint32(0, reference.length, true);
      listMap.setUint32(4, reference.length, true);
      listFactors.setUint32(0, reference.length, true);
      reference.forEach(([slot, f], i) => {
        listMap.setUint32(8 + i * 8, slot, true);
        listMap.setUint32(12 + i * 8, i, true);
        listFactors.setFloat32(4 + i * 4, f, true);
      });

      const render = (intensity: [Uint8Array, Uint8Array]) => {
        const engine = new core.WasmEngine();
        try {
          engine.reset_clock(120);
          expect(engine.dispatch(TYPE_LAYOUT_BIN, buildLayoutBin(fixtures).subarray(5))).toBeGreaterThanOrEqual(0);
          expect(engine.dispatch(TYPE_CHAN_BIN, buildChannelsBin(fixtures).subarray(5))).toBeGreaterThanOrEqual(0);
          expect(engine.dispatch(TYPE_INTENSITY_BIN, intensity[0])).toBeGreaterThanOrEqual(0);
          expect(engine.dispatch(TYPE_INTENSITY_FACTORS, intensity[1])).toBeGreaterThanOrEqual(0);
          return [0, 333, 1250].map((t) => {
            engine.render(t, 16);
            return Array.from(engine.get_dmx_view().slice(0, 64));
          });
        }
        finally {
          engine.free();
        }
      };
      const listed = render([new Uint8Array(listMap.buffer), new Uint8Array(listFactors.buffer)]);
      expect(render([map, factors])).toEqual(listed);
    }
  });
});

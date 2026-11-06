/**
 * Pattern order (Phase 5 + units, plan §4.6/§4.7): order sources, Reassign
 * ranks, folding, the units group / fixture / head / space with their
 * repeat per container, auto repeat, ghost lines and the segment edits.
 */
import { describe, expect, it } from 'vitest';
import { FixtureGroup } from '~/utils/engine/core/group';
import type { Fixture } from '~/utils/engine/core/fixture';
import { createEffect, createMotionSegment } from './defaults';
import {
  autoPatternRepeat, foldRanks, patternGhostLines, patternNumbers, patternRanks, patternUnitCount, setPatternCell,
  setPatternFold, setPatternLine, setPatternLit, setPatternOrder, setPatternRanks, setPatternSectors, setPatternShape,
  setPatternUnit, sidebarPatternGroups,
} from './pattern';
import type { PatternFixture } from './pattern';
import type { MotionPattern } from './types';

/** Fixtures in patch order at the given x positions (y = 0.5), one head each. */
function rig(xs: number[]): PatternFixture[] {
  return xs.map((x, i) => ({ id: `f${i}`, fixturePosition: { x, y: 0.5 } }));
}

/** A bar of `n` heads along its local x axis, centered at (cx, cy). */
function bar(id: string, cx: number, cy: number, n: number, rotation = 0, pitch = 0.02): PatternFixture {
  const a = (rotation * Math.PI) / 180;
  const heads = Array.from({ length: n }, (_, i) => {
    const lx = (i - (n - 1) / 2) * pitch;
    return { x: cx + lx * Math.cos(a), y: cy + lx * Math.sin(a), lx, ly: 0 };
  });
  return { id, fixturePosition: { x: cx, y: cy }, rotation, heads };
}

/** A pattern segment with `pattern` (unit fixture unless given). */
function seg(pattern: Partial<MotionPattern>) {
  return createMotionSegment('pattern', { id: 's', pattern: { unit: 'fixture', order: 'drawn', fold: 1, ...pattern } });
}

const fixtures = rig([0.1, 0.3, 0.5, 0.7, 0.9]);
const effect = createEffect('intensity', 'motion', fixtures.map(f => f.id), 'fx');
const line = { from: { x: 0, y: 0.5 }, to: { x: 1, y: 0.5 } };

describe('pattern order (fixture unit)', () => {
  it('orders by projection on the drawn line, one by one', () => {
    const reversed = { from: line.to, to: line.from };
    expect(patternNumbers(effect, seg({ line }), fixtures)).toEqual({ f0: 1, f1: 2, f2: 3, f3: 4, f4: 5 });
    expect(patternNumbers(effect, seg({ line: reversed }), fixtures)).toEqual({ f0: 5, f1: 4, f2: 3, f3: 2, f4: 1 });
  });

  it('detects symmetry when the line starts inside the rig', () => {
    const fromCenter = { from: { x: 0.5, y: 0.5 }, to: { x: 1, y: 0.5 } };
    expect(patternNumbers(effect, seg({ line: fromCenter }), fixtures)).toEqual({ f0: 3, f1: 2, f2: 1, f3: 2, f4: 3 });
  });

  it('sends whole fixtures (head null), folded every 2nd into 1-2-1-2', () => {
    const { entries, rankCount } = patternRanks(effect, seg({ fold: 2, line }), fixtures);
    expect(entries.map(e => [e.fixtureId, e.head, e.rank])).toEqual([
      ['f0', null, 0], ['f1', null, 1], ['f2', null, 0], ['f3', null, 1], ['f4', null, 0],
    ]);
    expect(rankCount).toBe(2);
    expect(patternNumbers(effect, seg({ fold: 3, line }), fixtures)).toEqual({ f0: 1, f1: 2, f2: 3, f3: 1, f4: 2 });
  });

  it('uses the patch order', () => {
    const shuffled = [fixtures[3]!, fixtures[0]!, fixtures[4]!, fixtures[1]!, fixtures[2]!];
    expect(patternNumbers(effect, seg({ order: 'patch' }), shuffled)).toEqual({ f3: 1, f0: 2, f4: 3, f1: 4, f2: 5 });
  });

  it('random fold: reproducible with the seed, one unit per step by default', () => {
    const a = patternNumbers(effect, seg({ fold: 'random', seed: 7 }), fixtures);
    expect(patternNumbers(effect, seg({ fold: 'random', seed: 7 }), fixtures)).toEqual(a);
    expect(Object.values(a).sort()).toEqual([1, 2, 3, 4, 5]);
    const others = [1, 2, 3, 4, 5, 6].map(s => JSON.stringify(patternNumbers(effect, seg({ fold: 'random', seed: s }), fixtures)));
    expect(new Set(others).size).toBeGreaterThan(1);
  });

  it('random fold lights `lit` units per step', () => {
    const { entries, rankCount } = patternRanks(effect, seg({ fold: 'random', seed: 3, lit: 2 }), fixtures);
    expect(rankCount).toBe(3); // 5 fixtures, 2 at once → 2 + 2 + 1
    const perStep = [0, 1, 2].map(r => entries.filter(e => e.rank === r).length).sort();
    expect(perStep).toEqual([1, 2, 2]);
  });

  it('random fold draws each container on its own', () => {
    const bars = [bar('A', 0.2, 0.5, 8), bar('B', 0.6, 0.5, 8)];
    const fx = createEffect('intensity', 'motion', ['A', 'B'], 'r');
    const n = patternNumbers(fx, seg({ unit: 'head', repeat: 'container', fold: 'random', seed: 5 }), bars);
    const a = [0, 1, 2, 3, 4, 5, 6, 7].map(i => n[`A#${i}`]);
    const b = [0, 1, 2, 3, 4, 5, 6, 7].map(i => n[`B#${i}`]);
    expect([...a].sort()).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(a).not.toEqual(b);
    expect(patternUnitCount(fx, seg({ unit: 'head', repeat: 'container' }), bars)).toBe(8);
    expect(patternUnitCount(fx, seg({ unit: 'head' }), bars)).toBe(16);
  });

  it('lets Reassign ranks override the order source', () => {
    const ranks = { f4: 0, f0: 1, f2: 1 };
    const n = patternNumbers(effect, seg({ order: 'patch', ranks, line }), fixtures);
    expect([n.f4, n.f0, n.f2]).toEqual([1, 2, 2]);
    expect(n.f1).toBeGreaterThanOrEqual(2);
    expect(n.f3).toBeGreaterThanOrEqual(2);
  });

  it('only covers the effect fixtures and only pattern segments', () => {
    const small = createEffect('intensity', 'motion', ['f1', 'f3'], 'fx2');
    expect(patternNumbers(small, seg({ order: 'patch' }), fixtures)).toEqual({ f1: 1, f3: 2 });
    expect(patternRanks(effect, createMotionSegment('travel'), fixtures)).toEqual({ entries: [], rankCount: 0 });
  });

  it('falls back to defaults for unknown stored values', () => {
    const old = createMotionSegment('pattern', { id: 's', pattern: { order: 'groups', every: 2, line } as never });
    expect(patternNumbers(effect, old, fixtures)).toEqual({ f0: 1, f1: 2, f2: 1, f3: 2, f4: 1 });
  });
});

describe('folding', () => {
  const five = { ranks: { a: 0, b: 1, c: 2, d: 3, e: 4 }, rankCount: 5 };

  it('every n-th, pairs and halves', () => {
    expect(foldRanks(five, 2).ranks).toEqual({ a: 0, b: 1, c: 0, d: 1, e: 0 });
    expect(foldRanks(five, 'pairs')).toEqual({ ranks: { a: 0, b: 0, c: 1, d: 1, e: 0 }, rankCount: 2 });
    expect(foldRanks(five, 'halves')).toEqual({ ranks: { a: 0, b: 0, c: 0, d: 1, e: 1 }, rankCount: 2 });
    expect(foldRanks({ ranks: { a: 0 }, rankCount: 1 }, 4)).toEqual({ ranks: { a: 0 }, rankCount: 1 });
    expect(foldRanks({ ranks: { a: 0 }, rankCount: 1 }, 'halves').rankCount).toBe(1);
  });
});

describe('group unit', () => {
  const groups = [{ fixtureIds: ['f4', 'f0'] }, { fixtureIds: ['f2'] }, { fixtureIds: ['f1', 'f3'] }];

  it('gives a sidebar group one number in sidebar order (patch)', () => {
    expect(patternNumbers(effect, seg({ unit: 'group', order: 'patch' }), fixtures, groups))
      .toEqual({ f4: 1, f0: 1, f2: 2, f1: 3, f3: 3 });
    // Fixtures outside every group follow, one number each.
    expect(patternNumbers(effect, seg({ unit: 'group', order: 'patch' }), fixtures, [{ fixtureIds: ['f2'] }]))
      .toEqual({ f2: 1, f0: 2, f1: 3, f3: 4, f4: 5 });
  });

  it('orders groups by their centroid on the line', () => {
    const left = [{ fixtureIds: ['f0', 'f1'] }, { fixtureIds: ['f3', 'f4'] }, { fixtureIds: ['f2'] }];
    expect(patternNumbers(effect, seg({ unit: 'group', line }), fixtures, left))
      .toEqual({ f0: 1, f1: 1, f2: 2, f3: 3, f4: 3 });
  });

  it('a Reassign click on one fixture ranks its whole group', () => {
    const n = patternNumbers(effect, seg({ unit: 'group', line, ranks: { f3: 0 } }), fixtures, groups);
    expect([n.f1, n.f3]).toEqual([1, 1]);
  });
});

describe('head unit', () => {
  const a = bar('A', 0.2, 0.5, 4);
  const b = bar('B', 0.6, 0.5, 4);
  const bars = [a, b];
  const fx = createEffect('intensity', 'motion', ['A', 'B'], 'bars');

  it('numbers every head across the rig', () => {
    const { entries, rankCount } = patternRanks(fx, seg({ unit: 'head', line }), bars);
    expect(rankCount).toBe(8);
    expect(entries.slice(0, 2)).toEqual([{ fixtureId: 'A', head: 0, rank: 0 }, { fixtureId: 'A', head: 1, rank: 1 }]);
    expect(patternNumbers(fx, seg({ unit: 'head', line }), bars)['B#3']).toBe(8);
  });

  it('repeats inside each fixture with the line of the reference fixture', () => {
    const inA = { from: { x: 0.168, y: 0.5 }, to: { x: 0.232, y: 0.5 } };
    const n = patternNumbers(fx, seg({ unit: 'head', repeat: 'container', line: inA }), bars);
    expect(n).toEqual({ 'A#0': 1, 'A#1': 2, 'A#2': 3, 'A#3': 4, 'B#0': 1, 'B#1': 2, 'B#2': 3, 'B#3': 4 });
    // From the middle of the bar outward: symmetric in every bar.
    const fromMiddle = { from: { x: 0.2, y: 0.5 }, to: { x: 0.232, y: 0.5 } };
    const m = patternNumbers(fx, seg({ unit: 'head', repeat: 'container', line: fromMiddle }), bars);
    expect([m['B#0'], m['B#1'], m['B#2'], m['B#3']]).toEqual([2, 1, 1, 2]);
  });

  it('follows the rotation of each fixture', () => {
    const flipped = bar('B', 0.6, 0.5, 4, 180);
    const inA = { from: { x: 0.168, y: 0.5 }, to: { x: 0.232, y: 0.5 } };
    const n = patternNumbers(fx, seg({ unit: 'head', repeat: 'container', line: inA }), [a, flipped]);
    // Head 0 of the flipped bar sits on the right in the world, but is first in its own frame.
    expect(n['B#0']).toBe(1);
    expect(flipped.heads![0]!.x).toBeGreaterThan(flipped.heads![3]!.x);
  });

  it('single-head fixtures follow the rig order', () => {
    const pars = [{ id: 'p0', fixturePosition: { x: 0.9, y: 0.5 } }, { id: 'p1', fixturePosition: { x: 0.8, y: 0.5 } }];
    const all = createEffect('intensity', 'motion', ['A', 'p0', 'p1'], 'mix');
    const inA = { from: { x: 0.168, y: 0.5 }, to: { x: 0.232, y: 0.5 } };
    const n = patternNumbers(all, seg({ unit: 'head', repeat: 'container', line: inA }), [a, ...pars]);
    expect([n['p1#0'], n['p0#0']]).toEqual([1, 2]);
    expect(n['A#3']).toBe(4);
  });

  it('Reassign ranks of one fixture apply to every fixture with the same head count', () => {
    const inA = { from: { x: 0.168, y: 0.5 }, to: { x: 0.232, y: 0.5 } };
    const n = patternNumbers(fx, seg({ unit: 'head', repeat: 'container', line: inA, ranks: { 'A#3': 0 } }), bars);
    expect([n['A#3'], n['B#3']]).toEqual([1, 1]);
  });

  it('draws the line again in every other fixture', () => {
    const inA = { from: { x: 0.17, y: 0.5 }, to: { x: 0.23, y: 0.5 } };
    const ghosts = patternGhostLines(fx, seg({ unit: 'head', repeat: 'container', line: inA }), bars);
    expect(ghosts).toHaveLength(1);
    expect(ghosts[0]!.from.x).toBeCloseTo(0.57);
    expect(ghosts[0]!.to.x).toBeCloseTo(0.63);
    expect(patternGhostLines(fx, seg({ unit: 'head', line: inA }), bars)).toEqual([]);
  });
});

describe('fixtures in each group', () => {
  it('restarts the order in every group', () => {
    const groups = [{ fixtureIds: ['f0', 'f1'] }, { fixtureIds: ['f3', 'f4'] }];
    const inFirst = { from: { x: 0.05, y: 0.5 }, to: { x: 0.35, y: 0.5 } };
    const n = patternNumbers(effect, seg({ repeat: 'container', line: inFirst }), fixtures, groups);
    expect([n.f0, n.f1, n.f3, n.f4]).toEqual([1, 2, 1, 2]);
  });
});

describe('space unit', () => {
  const square = [
    { id: 'p0', fixturePosition: { x: 0.05, y: 0.05 } }, { id: 'p1', fixturePosition: { x: 0.15, y: 0.05 } },
    { id: 'p2', fixturePosition: { x: 0.05, y: 0.15 } }, { id: 'p3', fixturePosition: { x: 0.15, y: 0.15 } },
  ];
  const fx = createEffect('intensity', 'motion', square.map(f => f.id), 'sq');
  const axis = { from: { x: 0, y: 0 }, to: { x: 1, y: 0 } };

  it('checker every 2nd is a chessboard', () => {
    const n = patternNumbers(fx, seg({ unit: 'space', shape: 'checker', cell: 0.1, fold: 2, line: axis }), square);
    expect(n).toEqual({ 'p0#0': 1, 'p1#0': 2, 'p2#0': 2, 'p3#0': 1 });
  });

  it('stripes follow the line, rings grow from its start', () => {
    const stripes = patternNumbers(fx, seg({ unit: 'space', shape: 'stripes', cell: 0.1, line: axis }), square);
    expect([stripes['p0#0'], stripes['p1#0'], stripes['p2#0'], stripes['p3#0']]).toEqual([1, 2, 1, 2]);
    const rings = patternNumbers(fx, seg({ unit: 'space', shape: 'rings', cell: 0.1, line: axis }), square);
    // Distances from the start: p0 0.7, p1 1.6, p3 2.1 cells → rings 1, 2, 3.
    expect([rings['p0#0'], rings['p1#0'], rings['p3#0']]).toEqual([1, 2, 3]);
  });

  it('sectors use their count', () => {
    const ring = [0, 1, 2, 3].map(k => ({ id: `r${k}`, fixturePosition: { x: 0.5 + Math.cos(k * Math.PI / 2 + 0.1) * 0.1, y: 0.5 + Math.sin(k * Math.PI / 2 + 0.1) * 0.1 } }));
    const rfx = createEffect('intensity', 'motion', ring.map(f => f.id), 'ring');
    const center = { from: { x: 0.5, y: 0.5 }, to: { x: 1, y: 0.5 } };
    expect(patternRanks(rfx, seg({ unit: 'space', shape: 'sectors', sectors: 2, line: center }), ring).rankCount).toBe(2);
    expect(patternRanks(rfx, seg({ unit: 'space', shape: 'sectors', sectors: 4, line: center }), ring).rankCount).toBe(4);
  });

  it('ranks every head on its own (head entries)', () => {
    const b = bar('B', 0.5, 0.5, 4);
    const one = createEffect('intensity', 'motion', ['B'], 'one');
    const { entries } = patternRanks(one, seg({ unit: 'space', shape: 'stripes', cell: 0.04, line: { from: { x: 0.46, y: 0.5 }, to: { x: 1, y: 0.5 } } }), [b]);
    expect(entries.map(e => [e.head, e.rank])).toEqual([[0, 0], [1, 0], [2, 1], [3, 1]]);
  });
});

describe('auto repeat (S-A)', () => {
  const bars = [bar('A', 0.2, 0.5, 4), bar('B', 0.6, 0.5, 4)];
  const inA = { from: { x: 0.17, y: 0.5 }, to: { x: 0.23, y: 0.5 } };

  it('a line inside one fixture repeats the heads in each fixture; leaving it orders the rig', () => {
    const inside = autoPatternRepeat({ unit: 'fixture', order: 'drawn', fold: 2, line: inA }, bars);
    expect(inside.switched).toBe('container');
    expect(inside.pattern).toMatchObject({ unit: 'head', repeat: 'container' });
    const out = autoPatternRepeat({ ...inside.pattern, line }, bars);
    expect(out).toMatchObject({ switched: 'rig', pattern: { unit: 'head', repeat: 'rig' } });
    expect(autoPatternRepeat({ unit: 'fixture', order: 'drawn', fold: 2, line }, bars).switched).toBeNull();
    expect(autoPatternRepeat({ unit: 'space', order: 'drawn', fold: 2, line: inA }, bars).switched).toBeNull();
  });
});

describe('pattern edits', () => {
  const base = seg({ fold: 2, ranks: { f0: 0 } });

  it('order changes clear ranks; the random fold draws a seed every time', () => {
    expect(setPatternOrder(base, 'patch').pattern).toEqual({ unit: 'fixture', order: 'patch', fold: 2 });
    expect(setPatternFold(base, 'random', 42).pattern).toMatchObject({ fold: 'random', seed: 42 });
    expect(setPatternFold(base, 'random').pattern!.seed).toEqual(expect.any(Number));
    expect(setPatternLit(base, 3.4).pattern!.lit).toBe(3);
    expect(setPatternLit(base, 0).pattern!.lit).toBe(1);
  });

  it('a drawn line sets the drawn order and ends the custom order', () => {
    const next = setPatternLine(setPatternOrder(base, 'patch'), { x: 0, y: 0 }, { x: 1, y: 1 });
    expect(next.pattern).toEqual({ unit: 'fixture', order: 'drawn', fold: 2, line: { from: { x: 0, y: 0 }, to: { x: 1, y: 1 } } });
  });

  it('unit, fold, shape, cell and ranks', () => {
    expect(setPatternUnit(base, 'head', 'container').pattern).toEqual({ unit: 'head', repeat: 'container', order: 'drawn', fold: 2 });
    expect(setPatternUnit(base, 'group', 'container').pattern!.repeat).toBeUndefined();
    expect(setPatternFold(base, 'halves').pattern!.fold).toBe('halves');
    expect(setPatternShape(base, 'rings').pattern!.shape).toBe('rings');
    expect(setPatternCell(base, 0.05).pattern!.cell).toBe(0.05);
    expect(setPatternSectors(base, 5).pattern!.sectors).toBe(5);
    expect(setPatternSectors(base, 99).pattern!.sectors).toBe(32);
    expect(setPatternRanks(base, { f1: 0, f2: 1 }).pattern!.ranks).toEqual({ f1: 0, f2: 1 });
    expect(setPatternRanks(base, {}).pattern!.ranks).toBeUndefined();
  });
});

describe('sidebarPatternGroups', () => {
  it('lists groups depth-first (direct fixtures first) and loose fixtures on their own', () => {
    const fx = (id: string) => ({ id }) as unknown as Fixture;
    const outer = new FixtureGroup('g1');
    const inner = new FixtureGroup('g2');
    outer.addChild(fx('a') as never);
    outer.addChild(inner);
    outer.addChild(fx('d') as never);
    inner.addChild(fx('b') as never);
    inner.addChild(fx('c') as never);
    const groups = sidebarPatternGroups([fx('z'), outer]);
    expect(groups.map(g => g.fixtureIds)).toEqual([['z'], ['a', 'd'], ['b', 'c']]);
  });
});

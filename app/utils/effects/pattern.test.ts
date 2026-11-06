/**
 * Pattern order (Phase 5): order sources, Reassign ranks, folding by
 * `every`, canvas numbers and the segment edits.
 */
import { describe, expect, it } from 'vitest';
import { FixtureGroup } from '~/utils/engine/core/group';
import type { Fixture } from '~/utils/engine/core/fixture';
import { createEffect, createMotionSegment } from './defaults';
import {
  foldRanks, patternNumbers, patternRanks, setPatternEvery, setPatternLine, setPatternOrder, setPatternRanks,
  sidebarPatternGroups,
} from './pattern';
import type { PatternFixture } from './pattern';
import type { MotionPattern } from './types';

/** Fixtures in patch order at the given x positions (y = 0.5). */
function rig(xs: number[]): PatternFixture[] {
  return xs.map((x, i) => ({ id: `f${i}`, fixturePosition: { x, y: 0.5 } }));
}

/** A pattern segment with `pattern`. */
function seg(pattern: MotionPattern) {
  return createMotionSegment('pattern', { id: 's', pattern });
}

const fixtures = rig([0.1, 0.3, 0.5, 0.7, 0.9]);
const effect = createEffect('intensity', 'motion', fixtures.map(f => f.id), 'fx');
const line = { from: { x: 0, y: 0.5 }, to: { x: 1, y: 0.5 } };

describe('pattern order', () => {
  it('orders by projection on the drawn line, one by one', () => {
    const reversed = { from: line.to, to: line.from };
    expect(patternNumbers(effect, seg({ order: 'drawn', every: 1, line }), fixtures))
      .toEqual({ f0: 1, f1: 2, f2: 3, f3: 4, f4: 5 });
    expect(patternNumbers(effect, seg({ order: 'drawn', every: 1, line: reversed }), fixtures))
      .toEqual({ f0: 5, f1: 4, f2: 3, f3: 2, f4: 1 });
  });

  it('detects symmetry when the line starts inside the rig', () => {
    const fromCenter = { from: { x: 0.5, y: 0.5 }, to: { x: 1, y: 0.5 } };
    expect(patternNumbers(effect, seg({ order: 'drawn', every: 1, line: fromCenter }), fixtures))
      .toEqual({ f0: 3, f1: 2, f2: 1, f3: 2, f4: 3 });
  });

  it('folds every 2nd into 1-2-1-2', () => {
    const { ranks, rankCount } = patternRanks(effect, seg({ order: 'drawn', every: 2, line }), fixtures);
    expect(ranks).toEqual({ f0: 0, f1: 1, f2: 0, f3: 1, f4: 0 });
    expect(rankCount).toBe(2);
    expect(patternNumbers(effect, seg({ order: 'drawn', every: 3, line }), fixtures))
      .toEqual({ f0: 1, f1: 2, f2: 3, f3: 1, f4: 2 });
    expect(foldRanks({ ranks: { a: 0 }, rankCount: 1 }, 4)).toEqual({ ranks: { a: 0 }, rankCount: 1 });
  });

  it('uses the patch order', () => {
    const shuffled = [fixtures[3]!, fixtures[0]!, fixtures[4]!, fixtures[1]!, fixtures[2]!];
    expect(patternNumbers(effect, seg({ order: 'patch', every: 1 }), shuffled))
      .toEqual({ f3: 1, f0: 2, f4: 3, f1: 4, f2: 5 });
  });

  it('gives a sidebar group one number', () => {
    const groups = [{ fixtureIds: ['f4', 'f0'] }, { fixtureIds: ['f2'] }, { fixtureIds: ['f1', 'f3'] }];
    expect(patternNumbers(effect, seg({ order: 'groups', every: 1 }), fixtures, groups))
      .toEqual({ f4: 1, f0: 1, f2: 2, f1: 3, f3: 3 });
    // Fixtures outside every group follow, one number each.
    expect(patternNumbers(effect, seg({ order: 'groups', every: 1 }), fixtures, [{ fixtureIds: ['f2'] }]))
      .toEqual({ f2: 1, f0: 2, f1: 3, f3: 4, f4: 5 });
  });

  it('shuffles reproducibly with the seed', () => {
    const a = patternNumbers(effect, seg({ order: 'random', every: 1, seed: 7 }), fixtures);
    expect(patternNumbers(effect, seg({ order: 'random', every: 1, seed: 7 }), fixtures)).toEqual(a);
    expect(Object.values(a).sort()).toEqual([1, 2, 3, 4, 5]);
    const others = [1, 2, 3, 4, 5, 6].map(s => JSON.stringify(patternNumbers(effect, seg({ order: 'random', every: 1, seed: s }), fixtures)));
    expect(new Set(others).size).toBeGreaterThan(1);
  });

  it('lets Reassign ranks override the order source', () => {
    const ranks = { f4: 0, f0: 1, f2: 1 };
    const n = patternNumbers(effect, seg({ order: 'patch', every: 1, ranks, line }), fixtures);
    expect([n.f4, n.f0, n.f2]).toEqual([1, 2, 2]);
    // Unranked fixtures join a near explicit rank or follow after.
    expect(n.f1).toBeGreaterThanOrEqual(2);
    expect(n.f3).toBeGreaterThanOrEqual(2);
  });

  it('only covers the effect fixtures and only pattern segments', () => {
    const small = createEffect('intensity', 'motion', ['f1', 'f3'], 'fx2');
    expect(patternNumbers(small, seg({ order: 'patch', every: 1 }), fixtures)).toEqual({ f1: 1, f3: 2 });
    expect(patternRanks(effect, createMotionSegment('travel'), fixtures)).toEqual({ ranks: {}, rankCount: 0 });
  });
});

describe('pattern edits', () => {
  const base = seg({ order: 'drawn', every: 2, ranks: { f0: 0 } });

  it('order changes clear ranks; random draws a seed', () => {
    expect(setPatternOrder(base, 'patch').pattern).toEqual({ order: 'patch', every: 2 });
    expect(setPatternOrder(base, 'random', 42).pattern).toEqual({ order: 'random', every: 2, seed: 42 });
    expect(setPatternOrder(base, 'random').pattern!.seed).toEqual(expect.any(Number));
  });

  it('a drawn line sets the drawn order and ends the custom order', () => {
    const next = setPatternLine(setPatternOrder(base, 'groups'), { x: 0, y: 0 }, { x: 1, y: 1 });
    expect(next.pattern).toEqual({ order: 'drawn', every: 2, line: { from: { x: 0, y: 0 }, to: { x: 1, y: 1 } } });
  });

  it('every and ranks', () => {
    expect(setPatternEvery(base, 4).pattern!.every).toBe(4);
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

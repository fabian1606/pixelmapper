/**
 * Tests of the shared fixture-set naming (`fixture-set-label.ts`): the
 * classification against sidebar groups and both formatters (preset rows,
 * effect timeline groups).
 */
import { describe, expect, it } from 'vitest';
import type { Fixture } from './core/fixture';
import { FixtureGroup } from './core/group';
import type { SceneNode } from './core/group';
import { describeFixtureSet, formatEffectSetLabel, formatPresetSetLabel } from './fixture-set-label';

/** Minimal stand-in for a fixture (only the id is read through `getAllFixtures`). */
function fx(id: string): Fixture {
  return { id, name: `Spot ${id}` } as unknown as Fixture;
}

/** A group with the given child nodes. */
function group(id: string, name: string, children: SceneNode[]): FixtureGroup {
  const g = new FixtureGroup(id, name);
  for (const c of children) g.children.push(c);
  return g;
}

const [a, b, c, d, e] = ['a', 'b', 'c', 'd', 'e'].map(fx) as [Fixture, Fixture, Fixture, Fixture, Fixture];
const inner = group('gi', 'Inner', [a]);
const front = group('gf', 'Front', [inner, b]);
const back = group('gb', 'Back', [c, d]);
const nodes: SceneNode[] = [front, back, e as unknown as SceneNode];
const nameOf = (id: string | number) => `Spot ${id}`;

describe('describeFixtureSet', () => {
  it('names exactly one group (nested groups count as members)', () => {
    expect(describeFixtureSet(['a', 'b'], nameOf, nodes)).toEqual({ kind: 'group', name: 'Front' });
  });

  it('prefers the largest group over a nested one', () => {
    expect(describeFixtureSet(['a'], nameOf, nodes)).toEqual({ kind: 'group', name: 'Inner' });
    expect(describeFixtureSet(['a', 'b', 'c', 'd'], nameOf, nodes)).toEqual({ kind: 'groups', names: ['Front', 'Back'] });
  });

  it('reports a whole group plus single fixtures', () => {
    expect(describeFixtureSet(['c', 'd', 'e'], nameOf, nodes)).toEqual({ kind: 'group-plus', name: 'Back', extra: 1 });
  });

  it('names a single fixture outside any whole group', () => {
    expect(describeFixtureSet(['e'], nameOf, nodes)).toEqual({ kind: 'fixture', name: 'Spot e' });
  });

  it('falls back to mixed', () => {
    expect(describeFixtureSet(['b', 'c'], nameOf, nodes)).toEqual({ kind: 'mixed', count: 2, firstName: 'Spot b' });
    expect(describeFixtureSet(['b', 'c'], nameOf)).toEqual({ kind: 'mixed', count: 2, firstName: 'Spot b' });
  });
});

describe('formatters', () => {
  it('formats preset rows like before', () => {
    expect(formatPresetSetLabel({ kind: 'group', name: 'Front' })).toBe('Front (Group)');
    expect(formatPresetSetLabel({ kind: 'group-plus', name: 'Back', extra: 2 })).toBe('Back (Group) + 2 more');
    expect(formatPresetSetLabel({ kind: 'mixed', count: 4, firstName: 'Spot b' })).toBe('Spot b + 3 more');
    expect(formatPresetSetLabel({ kind: 'fixture', name: 'Spot e' })).toBe('Spot e');
  });

  it('formats timeline groups: names, else "n of m"', () => {
    expect(formatEffectSetLabel({ kind: 'group', name: 'Front' }, 2, 5)).toBe('Front');
    expect(formatEffectSetLabel({ kind: 'groups', names: ['Front', 'Back'] }, 4, 5)).toBe('Front + Back');
    expect(formatEffectSetLabel({ kind: 'fixture', name: 'Robe Pixel 8' }, 1, 5)).toBe('Robe Pixel 8');
    expect(formatEffectSetLabel({ kind: 'group-plus', name: 'Back', extra: 1 }, 3, 5)).toBe('3 of 5');
    expect(formatEffectSetLabel({ kind: 'mixed', count: 3, firstName: 'x' }, 3, 5)).toBe('3 of 5');
  });
});

import { describe, expect, it } from 'vitest';
import type { Fixture } from '~/utils/engine/core/fixture';
import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';
import { buildPixelFixtures } from '~/utils/engine/scale-project';
import { collectFixtures, isCoveredBySelection } from '~/utils/engine/scene-tree';
import { seededRandom } from '~/utils/engine/perf-test-helpers';
import { FixtureIndex } from './fixture-index';
import { coveredFixtures, indexGroupsById } from './selection-cover';

/**
 * `coveredFixtures` (from the selected nodes) = the flat list filtered by
 * `isCoveredBySelection`, for random trees with nested groups, links,
 * duplicate ids and string / number ids; and it costs the covered
 * fixtures, not the project.
 */

/** Random tree over `fixtures`: nested groups, links, a duplicate id. */
function randomTree(seed: number): { roots: SceneNode[]; fixtures: Fixture[] } {
  const rnd = seededRandom(seed);
  const fixtures = buildPixelFixtures(3 * 300);
  // A duplicate id and a number id equal to another's string id.
  fixtures[7]!.id = fixtures[3]!.id;
  fixtures[9]!.id = 12345;
  fixtures[10]!.id = '12345';
  const roots: SceneNode[] = [];
  const groups: FixtureGroup[] = [];
  for (let g = 0; g < 12; g++) {
    const group = new FixtureGroup(g === 5 ? fixtures[20]!.id : `g${g}`, `G${g}`);
    const parent = groups.length && rnd() < 0.5 ? groups[Math.floor(rnd() * groups.length)]! : null;
    if (parent) parent.addChild(group);
    else roots.push(group);
    groups.push(group);
  }
  for (const f of fixtures) {
    if (rnd() < 0.5) roots.push(f);
    else groups[Math.floor(rnd() * groups.length)]!.addChild(f);
  }
  for (let k = 0; k < 40; k++) {
    groups[Math.floor(rnd() * groups.length)]!.addLink(fixtures[Math.floor(rnd() * fixtures.length)]!);
  }
  return { roots, fixtures };
}

describe('coveredFixtures', () => {
  it('equals the isCoveredBySelection filter of the flat list (random trees and selections)', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const { roots, fixtures } = randomTree(seed);
      const flat = collectFixtures(roots);
      const index = new FixtureIndex();
      index.update(flat);
      const groups = indexGroupsById(roots);
      const rnd = seededRandom(seed * 7);
      const allGroups = [...groups.values()].flat();
      for (let s = 0; s < 30; s++) {
        const ids = new Set<string | number>();
        const n = Math.floor(rnd() * 6);
        for (let k = 0; k < n; k++) {
          if (rnd() < 0.4) ids.add(allGroups[Math.floor(rnd() * allGroups.length)]!.id);
          else ids.add(fixtures[Math.floor(rnd() * fixtures.length)]!.id);
        }
        if (rnd() < 0.1) ids.add('no-such-id');
        // Large selections take the filter path.
        if (rnd() < 0.1) for (const f of fixtures) if (rnd() < 0.5) ids.add(f.id);
        expect(coveredFixtures(ids, index, groups)).toEqual(flat.filter(f => isCoveredBySelection(f, ids)));
      }
    }
  });

  it('costs the covered fixtures, not the project (333k pixels)', () => {
    const fixtures = buildPixelFixtures(1_000_000);
    const index = new FixtureIndex();
    index.update(fixtures);
    const groups = indexGroupsById(fixtures);
    // Warm the index maps (built once per list content).
    coveredFixtures(new Set([fixtures[0]!.id]), index, groups);
    // Reference: select all, one test per fixture (the filter path).
    const all = new Set(fixtures.map(f => f.id));
    let t = performance.now();
    expect(coveredFixtures(all, index, groups).length).toBe(fixtures.length);
    const allMs = performance.now() - t;
    const one = new Set([fixtures[123_456]!.id]);
    t = performance.now();
    for (let i = 0; i < 100; i++) coveredFixtures(one, index, groups);
    const perCall = (performance.now() - t) / 100;
    expect(coveredFixtures(one, index, groups)).toEqual([fixtures[123_456]]);
    // Relative to the full filter (load slows both alike): one covered
    // fixture costs a small fraction of a pass over the project.
    expect(perCall).toBeLessThan(Math.max(1, allMs / 20));
    t = performance.now();
    const many = new Set(fixtures.slice(0, 10_000).map(f => f.id));
    expect(coveredFixtures(many, index, groups).length).toBe(10_000);
    expect(performance.now() - t).toBeLessThan(Math.max(60, allMs));
  }, 120_000);
});

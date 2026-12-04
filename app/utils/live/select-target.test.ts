/**
 * Select targets: index of groups / fixtures, covered selection (group ids
 * expanded), adding and removing a target without mutating the input Set.
 */
import { describe, expect, it } from 'vitest';
import { FixtureGroup } from '~/utils/engine/core/group';
import type { SceneNode } from '~/utils/engine/core/group';
import { buildTargetIndex, coveredFixtureKeys, isTargetCovered, selectTargetKey, withTarget } from './select-target';

/** Scene: group g1 (fixtures 1, 2), fixture 3 on top level. */
function scene(): SceneNode[] {
  const g = new FixtureGroup('g1', 'Front');
  g.children.push({ id: 1, parent: g } as unknown as SceneNode, { id: 2, parent: g } as unknown as SceneNode);
  return [g, { id: 3, parent: null } as unknown as SceneNode];
}

describe('select target', () => {
  const index = buildTargetIndex(scene());

  it('keys targets like the dimmer group', () => {
    expect(selectTargetKey({ type: 'select', groupId: 'g1' })).toBe('group:g1');
    expect(selectTargetKey({ type: 'select', fixtureId: 3 })).toBe('fixture:3');
    expect(selectTargetKey({ type: 'select' })).toBeNull();
  });

  it('indexes every group and fixture', () => {
    expect(index.get('group:g1')).toEqual([1, 2]);
    expect(index.get('fixture:3')).toEqual([3]);
  });

  it('expands selected groups into their fixtures', () => {
    const covered = coveredFixtureKeys(new Set(['g1']), index);
    expect([...covered].sort()).toEqual(['1', '2']);
    expect(isTargetCovered([1, 2], covered)).toBe(true);
    expect(isTargetCovered([], covered)).toBe(false);
  });

  it('adds a target and returns a new Set', () => {
    const before = new Set<string | number>([3]);
    const next = withTarget(before, [1, 2], true, index);
    expect(next).not.toBe(before);
    expect([...next]).toEqual([3, 1, 2]);
    // Already selected: unchanged identity, no reactive write.
    expect(withTarget(next, [1], true, index)).toBe(next);
  });

  it('removes a target, splitting a selected group', () => {
    const next = withTarget(new Set(['g1', 3]), [1], false, index);
    expect([...next]).toEqual([2, 3]);
    const untouched = new Set<string | number>([3]);
    expect(withTarget(untouched, [1], false, index)).toBe(untouched);
  });
});

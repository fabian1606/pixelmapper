/**
 * Fixtures covered by a selection, in flat (sidebar) order — the result of
 * `flatFixtures.filter(f => isCoveredBySelection(f, ids))` — computed from
 * the selected nodes instead of testing every fixture: a selected fixture
 * id covers the fixtures with that id; a selected group covers every
 * fixture below it and every fixture linked into it or into a group below
 * it. Cost: the covered fixtures (plus one pass over the groups' child
 * lists to index the groups, cached per tree), not the project.
 */
import type { Fixture } from '~/utils/engine/core/fixture';
import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';
import { isCoveredBySelection } from '~/utils/engine/scene-tree';
import type { FixtureIndex } from './fixture-index';

/** Groups of a tree by id (every group with that id, pre-order). */
export function indexGroupsById(nodes: readonly SceneNode[]): Map<string | number, FixtureGroup[]> {
  const map = new Map<string | number, FixtureGroup[]>();
  const visit = (list: readonly SceneNode[]) => {
    for (let i = 0; i < list.length; i++) {
      const node = list[i]!;
      if (!(node instanceof FixtureGroup)) continue;
      const at = map.get(node.id);
      if (at) at.push(node);
      else map.set(node.id, [node]);
      visit(node.children);
    }
  };
  visit(nodes);
  return map;
}

/** Adds every fixture below `group` and every fixture linked into it or a group below it. */
function addGroupCover(group: FixtureGroup, out: Set<Fixture>): void {
  for (const f of group.links) out.add(f);
  for (const child of group.children) {
    if (child instanceof FixtureGroup) addGroupCover(child, out);
    else out.add(child);
  }
}

/**
 * Covered fixtures of `selectedIds` in flat order (see the file header).
 * `index` describes the flat list; `groups` the tree's groups by id.
 */
export function coveredFixtures(
  selectedIds: ReadonlySet<string | number>,
  index: FixtureIndex,
  groups: ReadonlyMap<string | number, readonly FixtureGroup[]>,
): Fixture[] {
  if (selectedIds.size === 0) return [];
  const list = index.fixtures;
  // A selection of a large part of the list (select all): one test per
  // fixture is cheaper than collecting and sorting the covered ones.
  if (selectedIds.size * 4 > list.length) return list.filter(f => isCoveredBySelection(f, selectedIds));
  const found = new Set<Fixture>();
  for (const id of selectedIds) {
    for (const f of index.withId(String(id))) if (f.id === id) found.add(f);
    const list = groups.get(id);
    if (list) for (const g of list) addGroupCover(g, found);
  }
  // Flat order; fixtures outside the list (stale links) are not covered.
  const positions: number[] = [];
  for (const f of found) {
    const i = index.indexOf(f);
    if (i >= 0) positions.push(i);
  }
  const sorted = Int32Array.from(positions).sort();
  const out: Fixture[] = new Array(sorted.length);
  for (let k = 0; k < sorted.length; k++) out[k] = index.at(sorted[k]!)!;
  return out;
}

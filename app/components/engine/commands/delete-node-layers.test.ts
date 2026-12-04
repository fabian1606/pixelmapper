/**
 * Deleting fixtures takes them out of the active layer assignments, undo
 * puts them back (preset-layers plan §7) — in `DeleteNodesCommand` itself,
 * no watcher. Plus the pure helpers of `~/utils/layers/fixture-removal`.
 */
import { describe, expect, it } from 'vitest';
import type { SceneNode } from '~/utils/engine/core/group';
import { FixtureGroup } from '~/utils/engine/core/group';
import type { LayerAssignment } from '~/utils/layers/types';
import { dropFixturesFromAssignments, restoreFixturesToAssignments } from '~/utils/layers/fixture-removal';
import { DeleteNodesCommand, type DeleteNodesLayerHost } from './delete-node-command';

/** Plain fixture node (only id / parent matter here). */
const node = (id: string) => ({ id, parent: null, channels: [], linkedIn: [] }) as unknown as SceneNode;

/** Host over a plain variable. */
function host(layers: LayerAssignment[]) {
  const state = { layers, writes: 0 };
  const h: DeleteNodesLayerHost = {
    getActiveLayers: () => state.layers,
    setActiveLayers: (next) => { state.layers = next; state.writes++; },
  };
  return { h, state };
}

describe('DeleteNodesCommand and layer assignments', () => {
  it('drops deleted fixtures (also inside a deleted group) and undo restores the list', () => {
    const a = node('a');
    const b = node('b');
    const group = new FixtureGroup('g', 'G');
    const c = node('c');
    group.addChild(c);
    const root: SceneNode[] = [a, b, group];
    const before: LayerAssignment[] = [{ presetId: 'L', fixtureIds: ['a', 'b'] }, { presetId: 'M', fixtureIds: ['c'] }];
    const { h, state } = host(before);
    const cmd = new DeleteNodesCommand(root, [a, group], h);
    cmd.execute();
    expect(state.layers).toEqual([{ presetId: 'L', fixtureIds: ['b'] }]);
    cmd.undo();
    expect(state.layers).toEqual(before);
  });

  it('writes nothing when no assignment holds a deleted fixture', () => {
    const a = node('a');
    const { h, state } = host([{ presetId: 'L', fixtureIds: ['b'] }]);
    const cmd = new DeleteNodesCommand([a, node('b')], [a], h);
    cmd.execute();
    cmd.undo();
    expect(state.writes).toBe(0);
  });

  it('undo after another layer change puts the fixtures back into their layers', () => {
    const a = node('a');
    const { h, state } = host([{ presetId: 'L', fixtureIds: ['a', 'b'] }]);
    const cmd = new DeleteNodesCommand([a, node('b')], [a], h);
    cmd.execute();
    state.layers = [{ presetId: 'L', fixtureIds: ['b'] }, { presetId: 'K', fixtureIds: ['d'] }];
    cmd.undo();
    expect(state.layers).toEqual([{ presetId: 'L', fixtureIds: ['b', 'a'] }, { presetId: 'K', fixtureIds: ['d'] }]);
  });
});

describe('fixture-removal helpers', () => {
  it('restores a removed assignment that is gone and keeps a fixture in several layers', () => {
    const dropped = dropFixturesFromAssignments(
      [{ presetId: 'L', fixtureIds: [1] }, { presetId: 'M', fixtureIds: [1, 2] }],
      new Set(['1']),
    )!;
    expect(dropped.next).toEqual([{ presetId: 'M', fixtureIds: [2] }]);
    expect(restoreFixturesToAssignments(dropped.next, dropped.removed)).toEqual([
      { presetId: 'M', fixtureIds: [2, 1] },
      { presetId: 'L', fixtureIds: [1] },
    ]);
  });
});

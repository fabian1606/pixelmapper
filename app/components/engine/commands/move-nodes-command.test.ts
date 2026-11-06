// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { MoveNodesCommand } from './move-nodes-command';
import { commandFromPayload, type ReplayContext } from './serializable-command';
import { isNoopMove, resolveMove } from '../composables/use-scene-tree-dnd';
import { Fixture } from '~/utils/engine/core/fixture';
import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';

/** Scene: root = [a, b, G[c, d]]. */
function scene() {
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((id) => {
    const f = Fixture.createRGBFixture(id);
    f.name = id.toUpperCase();
    return f;
  }) as [Fixture, Fixture, Fixture, Fixture];
  const g = new FixtureGroup('g', 'G');
  g.addChild(c);
  g.addChild(d);
  const root: SceneNode[] = [a, b, g];
  return { root, a, b, c, d, g };
}

/** Ids of a sibling list, for compact assertions. */
const ids = (list: SceneNode[]) => list.map(n => n.id);

describe('MoveNodesCommand', () => {
  it('moves a fixture into a group and undoes it', () => {
    const { root, a, g } = scene();
    const cmd = new MoveNodesCommand(root, [a], g, 2);
    cmd.execute();
    expect(ids(root)).toEqual(['b', 'g']);
    expect(ids(g.children)).toEqual(['c', 'd', 'a']);
    expect(a.parent).toBe(g);
    cmd.undo();
    expect(ids(root)).toEqual(['a', 'b', 'g']);
    expect(ids(g.children)).toEqual(['c', 'd']);
    expect(a.parent).toBeNull();
  });

  it('moves nodes from different parents as one block', () => {
    const { root, a, d } = scene();
    const cmd = new MoveNodesCommand(root, [d, a], null, 0);
    cmd.execute();
    expect(ids(root)).toEqual(['d', 'a', 'b', 'g']);
    cmd.undo();
    expect(ids(root)).toEqual(['a', 'b', 'g']);
  });

  it('never moves a group into itself', () => {
    const { root, g } = scene();
    const cmd = new MoveNodesCommand(root, [g], g, 0);
    cmd.execute();
    expect(ids(root)).toEqual(['a', 'b', 'g']);
  });

  it('replays from its payload', () => {
    const { root, a, g } = scene();
    const payload = new MoveNodesCommand(root, [a], g, 0).toPayload();
    const ctx = { sceneNodes: root } as unknown as ReplayContext;
    commandFromPayload('MoveNodes', payload, ctx)!.execute();
    expect(ids(g.children)).toEqual(['a', 'c', 'd']);
  });
});

describe('resolveMove', () => {
  it('appends to a group when dropped inside', () => {
    const { root, a, g } = scene();
    expect(resolveMove(root, [a], { node: g, position: 'inside' })).toMatchObject({ parent: g, index: 2 });
  });

  it('indexes relative to the list without the dragged node', () => {
    const { root, a, g } = scene();
    // Dropping `a` after `b` → root without a = [b, g] → index 1.
    expect(resolveMove(root, [a], { node: root[1]!, position: 'after' })).toMatchObject({ parent: null, index: 1 });
    expect(resolveMove(root, [a], { node: g, position: 'before' })).toMatchObject({ parent: null, index: 1 });
  });

  it('rejects drops onto a dragged group or its children', () => {
    const { root, c, g } = scene();
    expect(resolveMove(root, [g], { node: c, position: 'before' })).toBeNull();
    expect(resolveMove(root, [g], { node: g, position: 'inside' })).toBeNull();
  });

  it('detects moves that change nothing', () => {
    const { root, a, b } = scene();
    expect(isNoopMove(root, resolveMove(root, [a], { node: b, position: 'before' })!)).toBe(true);
    expect(isNoopMove(root, resolveMove(root, [a], { node: b, position: 'after' })!)).toBe(false);
  });
});

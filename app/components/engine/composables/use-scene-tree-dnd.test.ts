// @vitest-environment node
/**
 * `resolveMove` (one ancestor walk, counting instead of filtered copies,
 * optional prebuilt `moved` set) resolves every target like the old
 * implementation: random trees, random dragged sets, every target / position.
 */
import { describe, expect, it } from 'vitest';
import { isSelfOrDescendant } from '../commands/move-nodes-command';
import { Fixture } from '~/utils/engine/core/fixture';
import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';
import { seededRandom } from '~/utils/engine/perf-test-helpers';
import { resolveMove, type DropPosition, type DropTarget, type ResolvedMove } from './use-scene-tree-dnd';

/** Old implementation (reference only). */
function oldResolveMove(root: SceneNode[], nodes: SceneNode[], target: DropTarget): ResolvedMove | null {
  if (nodes.length === 0) return null;
  const moved = new Set(nodes);
  if (target.node && nodes.some(n => isSelfOrDescendant(target.node, n))) return null;
  let parent: FixtureGroup | null;
  let index: number;
  if (!target.node) {
    parent = null;
    index = root.filter(n => !moved.has(n)).length;
  } else if (target.position === 'inside' && target.node instanceof FixtureGroup) {
    parent = target.node;
    index = parent.children.filter(n => !moved.has(n)).length;
  } else {
    parent = target.node.parent;
    const list = (parent ? parent.children : root).filter(n => !moved.has(n));
    index = list.indexOf(target.node) + (target.position === 'after' ? 1 : 0);
  }
  return { nodes, parent, index };
}

/** Random tree plus all of its nodes. */
function randomTree(r: () => number): { root: SceneNode[]; all: SceneNode[] } {
  const all: SceneNode[] = [];
  let next = 0;
  const build = (depth: number): SceneNode[] => {
    const out: SceneNode[] = [];
    const n = Math.floor(r() * 5);
    for (let i = 0; i < n; i++) {
      const node: SceneNode = depth < 3 && r() < 0.35 ? new FixtureGroup(`g${next++}`) : new Fixture(`f${next++}`);
      if (node instanceof FixtureGroup) for (const c of build(depth + 1)) node.addChild(c);
      all.push(node);
      out.push(node);
    }
    return out;
  };
  return { root: build(0), all };
}

const POSITIONS: DropPosition[] = ['before', 'after', 'inside'];

describe('resolveMove', () => {
  it('matches the previous implementation on random trees', () => {
    const r = seededRandom(17);
    for (let round = 0; round < 300; round++) {
      const { root, all } = randomTree(r);
      const dragged = all.filter(() => r() < 0.3);
      // A node outside the tree as target / dragged node too.
      const stray = new Fixture('stray');
      const targets: DropTarget[] = [{ node: null, position: 'inside' }];
      for (const node of [...all, stray]) for (const position of POSITIONS) targets.push({ node, position });
      for (const nodes of [dragged, [...dragged, stray], []]) {
        const moved = new Set(nodes);
        for (const t of targets) {
          const expected = oldResolveMove(root, nodes, t);
          expect(resolveMove(root, nodes, t)).toEqual(expected);
          expect(resolveMove(root, nodes, t, moved)).toEqual(expected);
        }
      }
    }
  });
});

/**
 * Shift-range selection from the cached visible-row index gives the same
 * selection as the old per-click flatten + scan (random trees with
 * collapsed / expanded groups, duplicate ids, stale anchors).
 */
import { describe, expect, it } from 'vitest';
import { Fixture } from '~/utils/engine/core/fixture';
import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';
import { seededRandom } from '~/utils/engine/perf-test-helpers';
import { buildVisibleRowOrder, flattenVisibleNodes, rangeSelection } from './visible-row-order';

// ── Previous implementation (reference only) ──────────────────────────────

/** Old recursive flatten. */
function oldFlatten(nodes: SceneNode[]): SceneNode[] {
  const out: SceneNode[] = [];
  for (const node of nodes) {
    out.push(node);
    if (node instanceof FixtureGroup && node.expanded) out.push(...oldFlatten(node.children));
  }
  return out;
}

/** Old range branch of `ProjectEditor.handleSelect` (null = fall through). */
function oldRange(nodes: SceneNode[], selectionAnchor: string | number | null, id: string | number, selected: Set<string | number>) {
  const flat = oldFlatten(nodes);
  let anchor = selectionAnchor;
  if (anchor === null || !flat.some(n => n.id === anchor)) {
    anchor = flat.find(n => selected.has(n.id))?.id ?? null;
  }
  const a = anchor !== null ? flat.findIndex(n => n.id === anchor) : -1;
  const b = flat.findIndex(n => n.id === id);
  if (a === -1 || b === -1 || a === b) return null;
  const [lo, hi] = a < b ? [a, b] : [b, a];
  return new Set(flat.slice(lo, hi + 1).flatMap(n =>
    n instanceof FixtureGroup ? (n.expanded ? [] : n.getAllFixtures().map(f => f.id)) : [n.id]));
}

/** Random tree; ids from a small pool, so duplicates occur. */
function randomTree(r: () => number): { roots: SceneNode[]; ids: (string | number)[] } {
  const ids: (string | number)[] = [];
  const pick = () => {
    const id = r() < 0.15 && ids.length > 0 ? ids[Math.floor(r() * ids.length)]! : `n${Math.floor(r() * 40)}`;
    ids.push(id);
    return id;
  };
  const build = (depth: number): SceneNode[] => {
    const out: SceneNode[] = [];
    const n = Math.floor(r() * 5);
    for (let i = 0; i < n; i++) {
      if (depth < 3 && r() < 0.35) {
        const g = new FixtureGroup(pick());
        g.expanded = r() < 0.6;
        for (const c of build(depth + 1)) g.addChild(c);
        out.push(g);
      } else {
        out.push(new Fixture(pick()));
      }
    }
    return out;
  };
  return { roots: build(0), ids };
}

describe('visible row order', () => {
  it('flattens like the old recursive walk', () => {
    const r = seededRandom(11);
    for (let round = 0; round < 200; round++) {
      const { roots } = randomTree(r);
      expect(flattenVisibleNodes(roots)).toEqual(oldFlatten(roots));
    }
  });

  it('range selection equals the per-click scan', () => {
    const r = seededRandom(13);
    for (let round = 0; round < 300; round++) {
      const { roots, ids } = randomTree(r);
      const order = buildVisibleRowOrder(roots);
      const pool = [...ids, 'missing', null];
      for (let k = 0; k < 10; k++) {
        const anchor = pool[Math.floor(r() * pool.length)] ?? null;
        const id = ids.length > 0 && r() < 0.9 ? ids[Math.floor(r() * ids.length)]! : 'missing';
        const selected = new Set(ids.filter(() => r() < 0.2));
        expect(rangeSelection(order, anchor, id, selected)).toEqual(oldRange(roots, anchor, id, selected));
      }
    }
  });

  it('flattens a huge expanded group without stack / argument limits', () => {
    const g = new FixtureGroup('g');
    g.expanded = true;
    for (let i = 0; i < 300_000; i++) g.addChild(new Fixture(`f${i}`));
    expect(flattenVisibleNodes([g])).toHaveLength(300_001);
  });
});

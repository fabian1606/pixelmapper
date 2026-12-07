// @vitest-environment node
/**
 * Geometry + windowing of the fixture sidebar's scene tree: flattening
 * respects `expanded`, positions match the rows' Tailwind sizes, and a window
 * plus its spacers always add up to the full list height.
 */
import { describe, expect, it } from 'vitest';
import { Fixture } from '~/utils/engine/core/fixture';
import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';
import {
  GAP_UNITS,
  ROW_UNITS,
  SUB_PAD_UNITS,
  WINDOW_CHUNK,
  buildSceneLayout,
  listSize,
  windowEntries,
  windowIndices,
  type ListLayout,
  type WindowEntry,
} from './fixture-sidebar-layout';

/** A fixture with id `id`. */
const fx = (id: string) => new Fixture(id);

/** A group `id` holding `children` (expanded unless told otherwise). */
function grp(id: string, children: SceneNode[], expanded = true): FixtureGroup {
  const g = new FixtureGroup(id, id);
  for (const c of children) g.addChild(c);
  g.expanded = expanded;
  return g;
}

/** Height of a list's entries: rows (incl. nested groups) + spacers + gaps. */
function entriesUnits(list: ListLayout, entries: WindowEntry[]): number {
  let sum = 0;
  entries.forEach((e, k) => {
    if (k > 0) sum += GAP_UNITS;
    if (e.kind === 'spacer') sum += e.units;
    else if (e.kind === 'link') sum += ROW_UNITS;
    else sum += list.heights[list.children.indexOf(e.node)]!;
  });
  return sum;
}

describe('buildSceneLayout', () => {
  it('lists visible rows in pre-order and skips collapsed groups', () => {
    const a = fx('a');
    const inner = grp('inner', [fx('i1'), fx('i2')], false);
    const g = grp('g', [fx('c1'), inner]);
    const layout = buildSceneLayout([a, g, fx('z')]);
    expect(layout.visibleNodes.map(n => n.id)).toEqual(['a', 'g', 'c1', 'inner', 'z']);
    expect(layout.lists.has(g)).toBe(true);
    expect(layout.lists.has(inner)).toBe(false);
    expect([...layout.fixtureRows.keys()]).toEqual(['a', 'c1', 'z']);
  });

  it('positions rows like the DOM: h-8 rows, gap-1, py-0.5 sub lists', () => {
    const g = grp('g', [fx('c1'), fx('c2')]);
    const link = fx('l');
    g.links.push(link);
    const layout = buildSceneLayout([fx('a'), g, fx('z')]);
    const { root } = layout;
    const sub = 2 * SUB_PAD_UNITS + 3 * ROW_UNITS + 2 * GAP_UNITS;
    expect([...root.tops]).toEqual([0, 9, 9 + 8 + sub + 1]);
    expect([...root.heights]).toEqual([8, 8 + sub, 8]);
    const list = layout.lists.get(g)!;
    expect(listSize(list)).toBe(3);
    // Absolute tops: group row (9) + row (8) + padding (0.5), then every 9.
    expect([...list.tops]).toEqual([17.5, 26.5, 35.5]);
    expect(layout.totalUnits).toBe(root.tops[2]! + 8);
  });

  it('an expanded empty group still has its sub list padding', () => {
    const layout = buildSceneLayout([grp('g', [])]);
    expect(layout.totalUnits).toBe(ROW_UNITS + 2 * SUB_PAD_UNITS);
  });
});

describe('windowIndices / windowEntries', () => {
  const many = Array.from({ length: 1000 }, (_, i) => fx(`f${i}`));
  const layout = buildSceneLayout(many);
  const { root } = layout;

  it('mounts the chunk-aligned rows overlapping the view', () => {
    // Rows are 9 units apart: row 100 starts at 900.
    const idx = windowIndices(root, { top: 900, bottom: 1080 });
    expect(idx[0]).toBe(Math.floor(100 / WINDOW_CHUNK) * WINDOW_CHUNK);
    expect(idx[idx.length - 1]).toBe(Math.ceil(120 / WINDOW_CHUNK) * WINDOW_CHUNK - 1);
    expect(idx).toEqual(Array.from({ length: idx.length }, (_, k) => idx[0]! + k));
  });

  it('a partly visible row counts as visible', () => {
    const idx = windowIndices(root, { top: 907.5, bottom: 908 });
    expect(idx).toContain(100);
  });

  it('nothing outside the list, pinned rows always', () => {
    expect(windowIndices(root, { top: 1e9, bottom: 2e9 })).toEqual([]);
    expect(windowIndices(root, { top: 1e9, bottom: 2e9 }, [5, 999])).toEqual([5, 999]);
  });

  it('spacers + rows keep the full height for any window', () => {
    for (const [top, bottom, pins] of [[0, 300, []], [4000, 4400, [3, 990]], [8900, 9100, []], [-50, 20, [500]]] as const) {
      const idx = windowIndices(root, { top, bottom }, pins);
      const entries = windowEntries(root, idx);
      expect(entriesUnits(root, entries)).toBe(layout.totalUnits);
      expect(entries.filter(e => e.kind === 'node').length).toBe(idx.length);
      // No two spacers in a row, never an empty one.
      entries.forEach((e, k) => {
        if (e.kind !== 'spacer') return;
        expect(e.units).toBeGreaterThan(0);
        expect(entries[k + 1]?.kind).not.toBe('spacer');
      });
    }
  });

  it('windows a group sub list (children then links) in absolute units', () => {
    const kids = Array.from({ length: 200 }, (_, i) => fx(`k${i}`));
    const g = grp('g', kids);
    const linked = [fx('l1'), fx('l2')];
    g.links.push(...linked);
    const l = buildSceneLayout([fx('top'), g]);
    const list = l.lists.get(g)!;
    // The view at the very end of the group shows the link rows.
    const end = list.tops[201]! + ROW_UNITS;
    const entries = windowEntries(list, windowIndices(list, { top: end - 20, bottom: end }));
    expect(entries.filter(e => e.kind === 'link').map(e => e.key)).toEqual(['link:l1', 'link:l2']);
    expect(entries[0]!.kind).toBe('spacer');
    expect(entriesUnits(list, entries)).toBe(l.root.heights[1]! - ROW_UNITS - 2 * SUB_PAD_UNITS);
  });
});

// ── F2 rename order ─────────────────────────────────
describe('postOrder (F2 rename order)', () => {
  it('puts every group after its rows, as the former per-row listeners were mounted', async () => {
    const { postOrder } = await import('./fixture-sidebar-tree');
    const a = fx('a');
    const b = fx('b');
    const inner = grp('inner', [b]);
    const outer = grp('outer', [a, inner]);
    const c = fx('c');
    const { visibleNodes } = buildSceneLayout([outer, c]);
    expect(visibleNodes.map(n => n.id)).toEqual(['outer', 'a', 'inner', 'b', 'c']);
    expect(postOrder(visibleNodes).map(n => n.id)).toEqual(['a', 'b', 'inner', 'outer', 'c']);
  });
});

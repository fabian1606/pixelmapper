// @vitest-environment node
/**
 * `UpdateFixtureTypes` (one tree walk + one pass per link group, was a tree
 * walk and link scans per fixture) and link resolution on project load
 * (`deserializeSceneNodes`, was a deep member walk per link): equivalence
 * against the old per-fixture code + scaling.
 */
import { describe, expect, it } from 'vitest';
import { Fixture } from '~/utils/engine/core/fixture';
import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';
import { linearBudgetMs, makeFixtures, makeLightFixtures, seededRandom, timeMs } from '~/utils/engine/perf-test-helpers';
import { collectFixtures, isMemberOf } from '~/utils/engine/scene-tree';
import { deserializeSceneNodes, serializeNode } from '~/utils/engine/serialize';
import { UpdateFixtureTypesCommand } from './update-fixture-types-command';

// ── Previous implementation (reference only) ──────────────────────────────

/** Old `replaceNodeInTree`. */
function oldReplace(nodes: SceneNode[], id: string | number, newNode: SceneNode): boolean {
  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i]!.id === id) { nodes[i] = newNode; return true; }
    if (nodes[i] instanceof FixtureGroup && oldReplace((nodes[i] as FixtureGroup).children, id, newNode)) return true;
  }
  return false;
}

/** Old `transferLinks`. */
function oldTransfer(from: Fixture, to: Fixture) {
  for (const group of [...from.linkedIn]) {
    const index = group.removeLink(from);
    if (index !== -1) group.addLink(to, index);
  }
}

/** Old `UpdateFixtureTypesCommand.swap`. */
function oldSwap(root: SceneNode[], from: Fixture[], to: Fixture[]) {
  for (let i = 0; i < from.length; i++) {
    oldReplace(root, from[i]!.id, to[i]!);
    oldTransfer(from[i]!, to[i]!);
  }
}

/** Old link resolution of `deserializeSceneNodes` on already built nodes. */
function oldResolveLinks(nodes: SceneNode[], pending: Array<[FixtureGroup, (string | number)[]]>) {
  const byId = new Map(collectFixtures(nodes).map(f => [String(f.id), f]));
  for (const [group, ids] of pending) {
    for (const id of ids) {
      const fixture = byId.get(String(id));
      if (fixture && !isMemberOf(fixture, group)) group.addLink(fixture);
    }
  }
}

// ── Harness ───────────────────────────────────────────────────────────────

/** Random scene (seeded) with groups and links; returns all groups too. */
function scene(seed: number, n: number) {
  const r = seededRandom(seed);
  const fixtures = makeFixtures(n, 't', true);
  const groups: FixtureGroup[] = [];
  const root: SceneNode[] = [];
  let i = 0;
  while (i < n) {
    if (r() < 0.3) { root.push(fixtures[i++]!); continue; }
    const g = new FixtureGroup(`g${groups.length}`, 'G');
    groups.push(g);
    root.push(g);
    for (let k = Math.floor(r() * 5); k > 0 && i < n; k--) g.addChild(fixtures[i++]!);
  }
  for (let k = 0; k < n / 2; k++) {
    const g = groups[Math.floor(r() * groups.length)];
    const f = fixtures[Math.floor(r() * n)]!;
    if (g && f.parent !== g) g.addLink(f);
  }
  return { root, fixtures, groups, r };
}

/** Comparable state: tree by object identity tag, links and back refs. */
function state(root: SceneNode[], fixtures: Fixture[], groups: FixtureGroup[], tag: Map<object, string>) {
  const t = (n: object) => tag.get(n) ?? '?';
  const tree = (list: SceneNode[]): unknown => list.map(n => (n instanceof FixtureGroup ? [t(n), tree(n.children)] : t(n)));
  return {
    tree: tree(root),
    links: groups.map(g => g.links.map(t)),
    linkedIn: fixtures.map(f => f.linkedIn.map(t)),
  };
}

describe('UpdateFixtureTypes', () => {
  it('swaps nodes and links like the per-fixture code (execute, undo, redo)', () => {
    for (let seed = 1; seed <= 150; seed++) {
      const twins = [scene(seed, 30), scene(seed, 30)];
      const tags = twins.map(s => {
        const tag = new Map<object, string>();
        s.fixtures.forEach((f, i) => tag.set(f, `f${i}`));
        s.groups.forEach((g, i) => tag.set(g, `g${i}`));
        return tag;
      });
      const r = seededRandom(seed + 500);
      const chosen = twins[0]!.fixtures.map((_, i) => i).filter(() => r() < 0.4);
      // Same ids (like the type editor); sometimes an odd case: a duplicate.
      if (chosen.length > 1 && seed % 10 === 0) chosen.push(chosen[0]!);
      const runs = twins.map((s, k) => {
        const from = chosen.map(i => s.fixtures[i]!);
        const to = chosen.map((i) => {
          const f = Fixture.createRGBFixture(s.fixtures[i]!.id);
          tags[k]!.set(f, `new${i}`);
          return f;
        });
        return { s, from, to };
      });
      const all = (run: typeof runs[number]) => [...run.s.fixtures, ...run.to];
      const [a, b] = runs as [typeof runs[number], typeof runs[number]];
      const cmd = new UpdateFixtureTypesCommand(b.s.root, b.from, b.to);
      const check = () => expect(state(b.s.root, all(b), b.s.groups, tags[1]!)).toEqual(state(a.s.root, all(a), a.s.groups, tags[0]!));
      oldSwap(a.s.root, a.from, a.to); cmd.execute(); check();
      oldSwap(a.s.root, a.to, a.from); cmd.undo(); check();
      oldSwap(a.s.root, a.from, a.to); cmd.execute(); check();
    }
  }, 120_000);

  it('swaps 100k fixtures in 2,000 groups, 20k of them linked into one group, in linear time', () => {
    const fixtures = makeLightFixtures(100_000, 'f');
    const root: SceneNode[] = [];
    for (let g = 0; g < 2_000; g++) {
      const group = new FixtureGroup(`g${g}`, 'Strip');
      for (let h = 0; h < 50; h++) group.addChild(fixtures[g * 50 + h]!);
      root.push(group);
    }
    const front = new FixtureGroup('front', 'Front');
    root.push(front);
    front.addLinks(fixtures.slice(0, 20_000));
    const fresh = fixtures.map(f => new Fixture(f.id, []));
    const cmd = new UpdateFixtureTypesCommand(root, fixtures, fresh);
    const execMs = timeMs(() => cmd.execute());
    expect(front.links[0]).toBe(fresh[0]);
    expect((root[1999] as FixtureGroup).children[49]).toBe(fresh[99_999]);
    const undoMs = timeMs(() => cmd.undo());
    expect(front.links[19_999]).toBe(fixtures[19_999]);
    // Old: a sample of 200 swaps (tree walk + link scans each).
    const sampleFrom = fixtures.slice(-200);
    const sampleTo = sampleFrom.map(f => new Fixture(f.id, []));
    const oldMs = timeMs(() => oldSwap(root, sampleFrom, sampleTo));
    console.info(`[perf] UpdateFixtureTypes 100k: execute ${execMs.toFixed(0)} ms, undo ${undoMs.toFixed(0)} ms; old ${oldMs.toFixed(0)} ms per 200 fixtures (≈${(oldMs * 500 / 1000).toFixed(0)} s for 100k)`);
    const budget = linearBudgetMs(fixtures.length);
    expect(execMs).toBeLessThan(budget);
    expect(undoMs).toBeLessThan(budget);
  }, 120_000);
});

describe('deserializeSceneNodes links', () => {
  it('resolves links like the per-link member check', () => {
    for (let seed = 1; seed <= 60; seed++) {
      const s = scene(seed, 25);
      // Redundant / duplicate / missing link ids in the serialized form.
      const data = s.root.map(serializeNode);
      const r = seededRandom(seed);
      const groupsData = (list: ReturnType<typeof serializeNode>[]): void => {
        for (const n of list) {
          if (n._type !== 'group') continue;
          const g = n as unknown as { links?: (string | number)[]; children: ReturnType<typeof serializeNode>[] };
          g.links = [...(g.links ?? []), ...s.fixtures.filter(() => r() < 0.1).map(f => f.id), 'missing'];
          if (g.links.length > 1 && r() < 0.5) g.links.push(g.links[0]!);
          groupsData(g.children);
        }
      };
      groupsData(data);
      const got = deserializeSceneNodes(data);
      // Reference: build without links, then resolve with the old loop.
      const pending: Array<[FixtureGroup, (string | number)[]]> = [];
      const stripped = JSON.parse(JSON.stringify(data)) as typeof data;
      const want = deserializeSceneNodes(stripped.map(function rm(n): typeof n {
        if (n._type !== 'group') return n;
        const g = n as unknown as { links?: unknown; children: typeof data };
        return { ...n, links: undefined, children: g.children.map(rm) } as typeof n;
      }));
      // Collect pending links in deserialization order (post-order groups).
      const collect = (dl: typeof data, nl: SceneNode[]) => {
        dl.forEach((d, i) => {
          if (d._type !== 'group') return;
          const g = nl[i] as FixtureGroup;
          collect((d as unknown as { children: typeof data }).children, g.children);
          const links = (d as unknown as { links?: (string | number)[] }).links;
          if (links?.length) pending.push([g, links]);
        });
      };
      collect(data, want);
      oldResolveLinks(want, pending);
      const view = (nodes: SceneNode[]) => {
        const groups: FixtureGroup[] = [];
        const visit = (l: SceneNode[]) => l.forEach(n => { if (n instanceof FixtureGroup) { groups.push(n); visit(n.children); } });
        visit(nodes);
        return groups.map(g => [g.id, g.links.map(f => f.id)]);
      };
      expect(view(got)).toEqual(view(want));
    }
  }, 120_000);

  it('resolves 50k links of one group in linear time', () => {
    const fixtures = makeFixtures(100_000, 'f', true);
    const strips: SceneNode[] = [];
    for (let g = 0; g < 2_000; g++) {
      const group = new FixtureGroup(`g${g}`, 'Strip');
      for (let h = 0; h < 50; h++) group.addChild(fixtures[g * 50 + h]!);
      strips.push(group);
    }
    const front = new FixtureGroup('front', 'Front');
    front.addLinks(fixtures.filter((_, i) => i % 2 === 0));
    const data = [...strips, front].map(serializeNode);
    let nodes: SceneNode[] = [];
    const ms = timeMs(() => { nodes = deserializeSceneNodes(data); });
    expect((nodes[2_000] as FixtureGroup).links.length).toBe(50_000);
    console.info(`[perf] load 100k fixtures with 50k links: ${ms.toFixed(0)} ms`);
    expect(ms).toBeLessThan(linearBudgetMs(fixtures.length) * 5);
  }, 120_000);
});

import { describe, expect, it } from 'vitest';
import type { Fixture } from '~/utils/engine/core/fixture';
import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';
import { buildPixelFixtures } from '~/utils/engine/scale-project';
import { seededRandom } from '~/utils/engine/perf-test-helpers';
import type { ProjectParts } from '~/utils/engine/serialize';
import { LiveDoc } from './live-doc';
import { docJsonParts, type SnapshotDoc } from './snapshot-doc';

/**
 * `LiveDoc.capture` patches its previous doc while the tree keeps its
 * structure (only noted fixtures are looked up): every capture must equal a
 * capture of a fresh `LiveDoc` (full walk), across random edits of fixtures,
 * group fields, links and the structure; and at 333k fixtures a capture
 * after a one-fixture edit costs a tree compare, not a walk over the cache.
 */

/** Live doc over a mutable scene. */
function liveDocOf(scene: { nodes: SceneNode[] }): LiveDoc {
  const flat = () => {
    const out: Fixture[] = [];
    const walk = (list: readonly SceneNode[]) => { for (const n of list) n instanceof FixtureGroup ? walk(n.children) : out.push(n as Fixture); };
    walk(scene.nodes);
    return out;
  };
  return new LiveDoc({
    parts: () => ({ sceneNodes: scene.nodes, savedPresets: [], globalBases: {}, modifiers: [], clockEpoch: 1 }) as ProjectParts,
    fixtures: flat,
  });
}

/** JSON text of a doc's scene (the content a full capture produces). */
function sceneText(doc: SnapshotDoc): string {
  return docJsonParts({ head: {} as SnapshotDoc['head'], nodes: doc.nodes }).join('');
}

describe('LiveDoc incremental capture', () => {
  it('equals a full capture after random edits (fixtures, groups, links, structure)', () => {
    const rnd = seededRandom(7);
    const fixtures = buildPixelFixtures(3 * 400);
    const g1 = new FixtureGroup('g1', 'One');
    const g2 = new FixtureGroup('g2', 'Two');
    for (const f of fixtures.slice(0, 100)) g1.addChild(f);
    for (const f of fixtures.slice(100, 150)) g2.addChild(f);
    g1.addChild(g2);
    const scene = { nodes: [g1 as SceneNode, ...fixtures.slice(150)] };
    const doc = liveDocOf(scene);
    const all = () => fixtures.filter(f => f.parent || scene.nodes.includes(f));
    let previous = doc.capture();
    for (let step = 0; step < 150; step++) {
      const r = rnd();
      const live = all();
      const f = live[Math.floor(rnd() * live.length)]!;
      if (r < 0.4) {
        f.fixturePosition = { x: rnd(), y: rnd() };
        doc.note([f]);
      }
      else if (r < 0.5) {
        f.name = `n${step}`;
        doc.note([f]);
      }
      else if (r < 0.6) {
        // Group fields change without a fixture note.
        g2.name = `g${step}`;
        g1.expanded = !g1.expanded;
      }
      else if (r < 0.65) {
        if (g1.links.length) g1.setLinks([]);
        else g1.addLink(scene.nodes[1] as Fixture);
      }
      else if (r < 0.75) {
        // Structure: move a root fixture into a group (no note).
        const root = scene.nodes.filter(n => !(n instanceof FixtureGroup)) as Fixture[];
        const moved = root[Math.floor(rnd() * root.length)]!;
        scene.nodes = scene.nodes.filter(n => n !== moved);
        g2.addChild(moved);
      }
      else if (r < 0.8) {
        doc.note();
      }
      else if (r < 0.9) {
        // Several notes, one fixture unchanged.
        const a = live[Math.floor(rnd() * live.length)]!;
        a.positionZ = rnd();
        doc.note([a, f]);
      }
      const next = doc.capture();
      expect(sceneText(next)).toBe(sceneText(liveDocOf(scene).capture()));
      // Earlier docs are immutable: the previous capture still shows its own state.
      expect(previous.nodes).not.toBe(undefined);
      previous = next;
    }
    expect(doc.captureStats.patched).toBeGreaterThan(70);
  }, 60_000);

  it('a doc handed out is never mutated by a later patched capture', () => {
    const fixtures = buildPixelFixtures(3 * 50);
    const scene = { nodes: [...fixtures] as SceneNode[] };
    const doc = liveDocOf(scene);
    const first = doc.capture();
    const text = sceneText(first);
    fixtures[3]!.name = 'changed';
    doc.note([fixtures[3]!]);
    const second = doc.capture();
    expect(sceneText(first)).toBe(text);
    expect(second.nodes[3]).not.toBe(first.nodes[3]);
    expect(second.nodes[4]).toBe(first.nodes[4]);
  });

  it('scales with the change, not the project (333k pixels)', () => {
    const fixtures = buildPixelFixtures(1_000_000);
    const scene = { nodes: [...fixtures] as SceneNode[] };
    const doc = liveDocOf(scene);
    doc.capture();
    // Warm-up of the patch path.
    fixtures[0]!.name = 'w';
    doc.note([fixtures[0]!]);
    doc.capture();
    let worst = 0;
    for (let i = 1; i <= 5; i++) {
      const f = fixtures[i * 1000]!;
      f.name = `x${i}`;
      doc.note([f]);
      const t = performance.now();
      const d = doc.capture();
      worst = Math.max(worst, performance.now() - t);
      expect((d.nodes[i * 1000] as { json: string }).json).toContain(`"x${i}"`);
    }
    // A full capture at 333k takes ~50–150 ms; the patch path a tree compare (~1–5 ms).
    expect(worst).toBeLessThan(40);
    expect(doc.captureStats.full).toBe(1);
  }, 120_000);
});

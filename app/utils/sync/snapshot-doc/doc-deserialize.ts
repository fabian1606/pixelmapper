import type { Fixture } from '~/utils/engine/core/fixture';
import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';
import { collectFixtures, nonMembers } from '~/utils/engine/scene-tree';
import { deserializeFixtureOwned, deserializeHead, type RestoredProject, type SerializedFixture } from '~/utils/engine/serialize';
import type { FixtureFragment } from './fixture-fragment';
import type { DocNode, SnapshotDoc } from './snapshot-doc';

/**
 * Live state of a `SnapshotDoc` (the doc counterpart of
 * `deserializeProject`): groups are rebuilt, every fixture is parsed from its
 * fragment — or taken over from the live project when `reuse` returns a live
 * fixture whose current serialization is that fragment (an unchanged fixture
 * deserializes to an equal object, so keeping it is the same state).
 */

// ── Options ──────────────────────────────────────────────────────────────────

export interface DocDeserializeOptions {
  /** A live fixture that serializes to `fragment` exactly, if any. */
  reuse?(fragment: FixtureFragment): Fixture | undefined;
  /** Called for every fixture with the fragment it now corresponds to. */
  loaded?(fixture: Fixture, fragment: FixtureFragment, reused: boolean): void;
}

// ── Fixtures ─────────────────────────────────────────────────────────────────

/** Live fixture of a fragment (a fresh parse owned by the fixture). */
export function fixtureOfFragment(fragment: FixtureFragment): Fixture {
  return deserializeFixtureOwned(JSON.parse(fragment.json) as SerializedFixture);
}

// ── Scene ────────────────────────────────────────────────────────────────────

/**
 * Scene tree of doc nodes; group links are resolved by fixture id once all
 * fixtures exist (same rules as `deserializeSceneNodes`). `fixtureOf` builds
 * (or reuses) the fixture of a fragment.
 */
export function sceneOfDocNodes(nodes: readonly DocNode[], fixtureOf: (fragment: FixtureFragment) => Fixture): SceneNode[] {
  const pendingLinks: Array<[FixtureGroup, readonly (string | number)[]]> = [];
  const build = (node: DocNode, parent: FixtureGroup | null): SceneNode => {
    if (node.kind === 'group') {
      const group = new FixtureGroup(node.id, node.name);
      group.expanded = node.expanded;
      group.parent = parent;
      group.children = node.children.map(child => build(child, group));
      if (node.links?.length) pendingLinks.push([group, node.links]);
      return group;
    }
    const fixture = fixtureOf(node);
    fixture.parent = parent;
    return fixture;
  };
  const scene = nodes.map(n => build(n, null));
  if (pendingLinks.length === 0) return scene;
  const byId = new Map(collectFixtures(scene).map(f => [String(f.id), f]));
  for (const [group, ids] of pendingLinks) {
    const fixtures = ids.map(id => byId.get(String(id))).filter((f): f is Fixture => !!f);
    group.addLinks(nonMembers(group, fixtures));
  }
  return scene;
}

// ── Project ──────────────────────────────────────────────────────────────────

/**
 * Live state of a doc. Throws `IncompatibleProjectError` for another schema
 * version (checked before any fixture is built).
 */
export function deserializeDoc(doc: SnapshotDoc, opts: DocDeserializeOptions = {}): RestoredProject {
  const head = deserializeHead(doc.head);
  const sceneNodes = sceneOfDocNodes(doc.nodes, (fragment) => {
    const live = opts.reuse?.(fragment);
    if (live) {
      // A reused fixture leaves its old tree: links are rebuilt from the doc
      // (a fresh fixture starts with no link groups either).
      live.linkedIn = [];
      opts.loaded?.(live, fragment, true);
      return live;
    }
    const fixture = fixtureOfFragment(fragment);
    opts.loaded?.(fixture, fragment, false);
    return fixture;
  });
  return { sceneNodes, ...head };
}

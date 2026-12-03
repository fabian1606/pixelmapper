// @vitest-environment node
/**
 * Linked group membership (see `FixtureGroup.links`): Ctrl+G linking,
 * ungroup promotion, delete/move cleanup, Make Primary, persistence and the
 * selection rules that follow links.
 */
import { describe, expect, it } from 'vitest';
import { GroupNodesCommand, UngroupNodesCommand, planGrouping } from './group-command';
import { DeleteNodesCommand } from './delete-node-command';
import { MoveNodesCommand } from './move-nodes-command';
import { AddLinksCommand, MakePrimaryCommand, RemoveLinkCommand } from './link-commands';
import { commandFromPayload, type ReplayContext } from './serializable-command';
import { Fixture } from '~/utils/engine/core/fixture';
import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';
import { serializeNode, deserializeSceneNodes } from '~/utils/engine/serialize';
import { collectFixtures, isCoveredBySelection } from '~/utils/engine/scene-tree';
import { buildSelectionPath, resolveClickSelection } from '~/utils/engine/selection-logic';

/**
 * Scene: root = [L[l1, l2], R[r1, r2], mh]
 * (left bars, right bars, a loose moving head).
 */
function scene() {
  const make = (id: string) => {
    const f = Fixture.createRGBFixture(id);
    f.name = id.toUpperCase();
    return f;
  };
  const [l1, l2, r1, r2, mh] = ['l1', 'l2', 'r1', 'r2', 'mh'].map(make) as [Fixture, Fixture, Fixture, Fixture, Fixture];
  const left = new FixtureGroup('L', 'Left');
  left.addChild(l1);
  left.addChild(l2);
  const right = new FixtureGroup('R', 'Right');
  right.addChild(r1);
  right.addChild(r2);
  const root: SceneNode[] = [left, right, mh];
  return { root, left, right, l1, l2, r1, r2, mh };
}

const ids = (list: readonly SceneNode[]) => list.map(n => n.id);

/** Minimal replay context over a scene root. */
function ctx(root: SceneNode[]): ReplayContext {
  return {
    sceneNodes: root,
    flatFixtures: collectFixtures(root),
    modifiers: [],
    savedPresets: [],
    setSavedPresets() {},
    getSelectedPresetId: () => null,
    setSelectedPresetId() {},
  };
}

describe('FixtureGroup links', () => {
  it('keeps back references in sync and includes links in getAllFixtures once', () => {
    const { left, right, r1 } = scene();
    left.addLink(r1);
    left.addLink(r1);
    expect(ids(left.links)).toEqual(['r1']);
    expect(r1.linkedIn).toEqual([left]);
    expect(ids(left.getAllFixtures())).toEqual(['l1', 'l2', 'r1']);
    expect(ids(right.getAllFixtures())).toEqual(['r1', 'r2']);
    left.removeLink(r1);
    expect(r1.linkedIn).toEqual([]);
  });
});

describe('Ctrl+G with linked membership', () => {
  it('moves everything when all nodes share a parent (plain nested group)', () => {
    const { l1, l2 } = scene();
    const plan = planGrouping([l1, l2]);
    expect(ids(plan.move)).toEqual(['l1', 'l2']);
    expect(plan.link).toEqual([]);
  });

  it('links grouped fixtures and moves loose ones across parents, and undoes it', () => {
    const { root, left, right, l1, r1, mh } = scene();
    const front = new FixtureGroup('F', 'Front');
    const cmd = new GroupNodesCommand(root, [l1, r1, mh], front);
    cmd.execute();

    // The moving head moved; the bars stay in their primary groups.
    expect(ids(root)).toEqual(['L', 'R', 'F']);
    expect(ids(front.children)).toEqual(['mh']);
    expect(ids(front.links)).toEqual(['l1', 'r1']);
    expect(l1.parent).toBe(left);
    expect(r1.parent).toBe(right);
    expect(ids(front.getAllFixtures())).toEqual(['mh', 'l1', 'r1']);
    // The flat fixture list (engine layout) never sees a fixture twice.
    expect(ids(collectFixtures(root))).toEqual(['l1', 'l2', 'r1', 'r2', 'mh']);

    cmd.undo();
    expect(ids(root)).toEqual(['L', 'R', 'mh']);
    expect(l1.linkedIn).toEqual([]);
    expect(r1.linkedIn).toEqual([]);
    expect(mh.parent).toBeNull();
  });

  it('places an all-linked group after the first fixture\'s top-level group', () => {
    const { root, l1, r1 } = scene();
    const front = new FixtureGroup('F', 'Front');
    new GroupNodesCommand(root, [l1, r1], front).execute();
    expect(ids(root)).toEqual(['L', 'F', 'R', 'mh']);
    expect(front.children).toEqual([]);
    expect(ids(front.links)).toEqual(['l1', 'r1']);
  });

  it('replays with the recorded link split', () => {
    const { root, l1, r1, mh } = scene();
    const front = new FixtureGroup('F', 'Front');
    const payload = new GroupNodesCommand(root, [l1, r1, mh], front).toPayload();
    expect(payload.linkIds).toEqual(['l1', 'r1']);

    const other = scene();
    commandFromPayload('GroupNodes', payload, ctx(other.root))!.execute();
    const replayed = other.root.find(n => n.id === 'F') as FixtureGroup;
    expect(ids(replayed.links)).toEqual(['l1', 'r1']);
    expect(ids(replayed.children)).toEqual(['mh']);
  });
});

describe('Ungroup', () => {
  it('moves a root-level fixture into its first linked group, and undoes it', () => {
    const { root, left, right, l1 } = scene();
    right.addLink(l1);
    const cmd = new UngroupNodesCommand(root, left);
    cmd.execute();
    expect(l1.parent).toBe(right);
    expect(right.links).toEqual([]);
    expect(ids(right.children)).toEqual(['r1', 'r2', 'l1']);
    expect(ids(root)).toEqual(['l2', 'R', 'mh']);

    cmd.undo();
    expect(l1.parent).toBe(left);
    expect(ids(left.children)).toEqual(['l1', 'l2']);
    expect(ids(right.children)).toEqual(['r1', 'r2']);
    expect(ids(right.links)).toEqual(['l1']);
    expect(ids(root)).toEqual(['L', 'R', 'mh']);
  });

  it('hands a nested group\'s links up to the parent group', () => {
    const { root, left, r1 } = scene();
    const inner = new FixtureGroup('I', 'Inner');
    left.addChild(inner);
    inner.addLink(r1);
    const cmd = new UngroupNodesCommand(root, inner);
    cmd.execute();
    expect(ids(left.links)).toEqual(['r1']);
    cmd.undo();
    expect(left.links).toEqual([]);
    expect(ids(inner.links)).toEqual(['r1']);
  });
});

describe('Delete', () => {
  it('drops the links of deleted fixtures and restores them on undo', () => {
    const { root, left, r1 } = scene();
    left.addLink(r1);
    const cmd = new DeleteNodesCommand(root, [r1]);
    cmd.execute();
    expect(left.links).toEqual([]);
    cmd.undo();
    expect(ids(left.links)).toEqual(['r1']);
    expect(r1.linkedIn).toEqual([left]);
  });

  it('removes a deleted group\'s links from the linked fixtures', () => {
    const { root, left, r1 } = scene();
    left.addLink(r1);
    const cmd = new DeleteNodesCommand(root, [left]);
    cmd.execute();
    expect(r1.linkedIn).toEqual([]);
    cmd.undo();
    expect(r1.linkedIn).toEqual([left]);
  });
});

describe('Move', () => {
  it('drops a link that becomes redundant when the fixture moves into that group', () => {
    const { root, left, r1 } = scene();
    left.addLink(r1);
    const cmd = new MoveNodesCommand(root, [r1], left, 0);
    cmd.execute();
    expect(r1.parent).toBe(left);
    expect(left.links).toEqual([]);
    cmd.undo();
    expect(ids(left.links)).toEqual(['r1']);
  });
});

describe('Link commands', () => {
  it('AddLinks skips members and undoes', () => {
    const { left, l1, r1 } = scene();
    const cmd = new AddLinksCommand(left, [l1, r1]);
    cmd.execute();
    expect(ids(left.links)).toEqual(['r1']);
    cmd.undo();
    expect(left.links).toEqual([]);
  });

  it('RemoveLink restores the link position on undo', () => {
    const { left, r1, r2 } = scene();
    left.addLink(r1);
    left.addLink(r2);
    const cmd = new RemoveLinkCommand(left, r1);
    cmd.execute();
    expect(ids(left.links)).toEqual(['r2']);
    cmd.undo();
    expect(ids(left.links)).toEqual(['r1', 'r2']);
  });

  it('MakePrimary swaps the real node and the link', () => {
    const { root, left, right, r1 } = scene();
    left.addLink(r1);
    const cmd = new MakePrimaryCommand(root, r1, left);
    cmd.execute();
    expect(r1.parent).toBe(left);
    expect(ids(left.children)).toEqual(['l1', 'l2', 'r1']);
    expect(left.links).toEqual([]);
    expect(ids(right.links)).toEqual(['r1']);

    cmd.undo();
    expect(r1.parent).toBe(right);
    expect(ids(right.children)).toEqual(['r1', 'r2']);
    expect(ids(left.links)).toEqual(['r1']);
    expect(right.links).toEqual([]);
  });
});

describe('Persistence', () => {
  it('round-trips links by fixture id', () => {
    const { root, left, r1 } = scene();
    left.addLink(r1);
    const restored = deserializeSceneNodes(root.map(serializeNode));
    const l = restored[0] as FixtureGroup;
    const r = restored[1] as FixtureGroup;
    expect(ids(l.links)).toEqual(['r1']);
    expect(l.links[0]).toBe(r.children[0]);
    expect(r.children[0] && (r.children[0] as Fixture).linkedIn).toEqual([l]);
  });

  it('drops links to missing fixtures and to own members', () => {
    const { root } = scene();
    const data = root.map(serializeNode);
    (data[0] as { links?: string[] }).links = ['ghost', 'l1'];
    const restored = deserializeSceneNodes(data);
    expect((restored[0] as FixtureGroup).links).toEqual([]);
  });
});

describe('Selection through links', () => {
  it('a selected linked group covers its linked fixtures', () => {
    const { left, r1, r2 } = scene();
    left.addLink(r1);
    const selected = new Set(['L']);
    expect(isCoveredBySelection(r1, selected)).toBe(true);
    expect(isCoveredBySelection(r2, selected)).toBe(false);
  });

  it('a plain click selects the primary group', () => {
    const { left, r1 } = scene();
    left.addLink(r1);
    const path = buildSelectionPath(r1, new Set());
    expect(resolveClickSelection(path, new Set(), false, false).nextSelected).toEqual(new Set(['R']));
  });

  it('double-click drills into a selected linked group', () => {
    const { left, r1 } = scene();
    left.addLink(r1);
    const selected = new Set<string | number>(['L']);
    const path = buildSelectionPath(r1, selected);
    expect(ids(path)).toEqual(['L', 'r1']);
    expect(resolveClickSelection(path, selected, true, false).nextSelected).toEqual(new Set(['r1']));
  });

  it('additive click on another linked member stays inside the linked group', () => {
    const { left, r1, r2 } = scene();
    left.addLink(r1);
    left.addLink(r2);
    // r1 was drilled out of L; r2 (primary R, linked in L) joins it.
    const selected = new Set<string | number>(['r1']);
    const path = buildSelectionPath(r2, selected);
    expect(resolveClickSelection(path, selected, false, true).nextSelected).toEqual(new Set(['r1', 'r2']));
  });
});

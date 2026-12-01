/**
 * Commands for linked group membership (see `architecture/core-concepts.md`,
 * "Linked membership"): a fixture lives in one primary group (the tree) and
 * can additionally be *linked* into other groups.
 *
 * - `AddLinks`     — links fixtures into a group (sidebar Alt+drop).
 * - `RemoveLink`   — "Remove from group" on a link row.
 * - `MakePrimary`  — swaps a link with the real node: the linked group
 *                    becomes the primary group, the old one gets a link.
 */
import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';
import type { Fixture } from '~/utils/engine/core/fixture';
import {
  captureLinks,
  findNodeInTree,
  indexNodesById,
  isMemberOf,
  pruneRedundantLinks,
  restoreLinks,
  type LinkSnapshot,
} from '~/utils/engine/scene-tree';
import { type SerializableCommand, registerCommand } from './serializable-command';

/** No-op stand-in when a replayed payload references nodes that are gone. */
const MISSING = (what: string) => ({ description: `${what} (missing)`, execute() {}, undo() {} });

/** Looks a group up by id, or null. */
function findGroup(nodes: SceneNode[], id: string | number): FixtureGroup | null {
  const node = findNodeInTree(nodes, id);
  return node instanceof FixtureGroup ? node : null;
}

/** Looks fixtures up by id, skipping missing ids and groups (one tree walk for many ids). */
function findFixtures(nodes: SceneNode[], ids: (string | number)[]): Fixture[] {
  const index = ids.length > 1 ? indexNodesById(nodes) : null;
  return ids
    .map(id => (index ? index.get(id) : findNodeInTree(nodes, id)))
    .filter((n): n is Fixture => !!n && !(n instanceof FixtureGroup));
}

// ── AddLinks ─────────────────────────────────────────────

/** Links fixtures into `group` at `index`; fixtures that are members already are skipped. */
export class AddLinksCommand implements SerializableCommand {
  /**
   * No fixture's engine fields (placement, patch, channels) change: the
   * engine store's sync only re-checks the fixture list (see `touchedFixturesOf`).
   */
  touchedFixtures(): [] {
    return [];
  }

  readonly commandType = 'AddLinks';
  description = 'Link to Group';

  private added: Fixture[] = [];

  constructor(
    private group: FixtureGroup,
    private fixtures: Fixture[],
    private index: number = group.links.length,
  ) { }

  toPayload() {
    return { groupId: this.group.id, fixtureIds: this.fixtures.map(f => f.id), index: this.index };
  }

  execute() {
    // Membership is decided against the group before any link is added.
    const members = new Set(this.group.getAllFixtures());
    this.added = this.fixtures.filter(f => !members.has(f));
    this.group.insertLinksAt(this.added, this.index);
  }

  undo() {
    this.group.removeLinks(new Set(this.added));
  }
}

registerCommand('AddLinks', (payload, ctx) => {
  const group = findGroup(ctx.sceneNodes, payload.groupId);
  if (!group) return MISSING('AddLinks');
  return new AddLinksCommand(group, findFixtures(ctx.sceneNodes, payload.fixtureIds ?? []), payload.index ?? group.links.length);
});

// ── RemoveLink ───────────────────────────────────────────

/** Removes one fixture's link from a group (the fixture itself stays). */
export class RemoveLinkCommand implements SerializableCommand {
  /**
   * No fixture's engine fields (placement, patch, channels) change: the
   * engine store's sync only re-checks the fixture list (see `touchedFixturesOf`).
   */
  touchedFixtures(): [] {
    return [];
  }

  readonly commandType = 'RemoveLink';
  description = 'Remove from Group';

  private index = -1;

  constructor(private group: FixtureGroup, private fixture: Fixture) { }

  toPayload() {
    return { groupId: this.group.id, fixtureId: this.fixture.id };
  }

  execute() {
    this.index = this.group.removeLink(this.fixture);
  }

  undo() {
    if (this.index !== -1) this.group.addLink(this.fixture, this.index);
  }
}

registerCommand('RemoveLink', (payload, ctx) => {
  const group = findGroup(ctx.sceneNodes, payload.groupId);
  const [fixture] = findFixtures(ctx.sceneNodes, [payload.fixtureId]);
  if (!group || !fixture) return MISSING('RemoveLink');
  return new RemoveLinkCommand(group, fixture);
});

// ── MakePrimary ──────────────────────────────────────────

/**
 * Makes a linked group the fixture's primary group: the fixture node moves
 * to the end of `group.children`, the link there is dropped and the former
 * primary group (if any) gets a link instead — unless the fixture stays a
 * member of it anyway (e.g. `group` is nested inside it).
 */
export class MakePrimaryCommand implements SerializableCommand {
  /**
   * No fixture's engine fields (placement, patch, channels) change: the
   * engine store's sync only re-checks the fixture list (see `touchedFixturesOf`).
   */
  touchedFixtures(): [] {
    return [];
  }

  readonly commandType = 'MakePrimary';
  description = 'Make Primary Group';

  private linkSnapshot: LinkSnapshot = [];
  private restoreParent: FixtureGroup | null = null;
  private restoreIndex = -1;

  constructor(
    private rootNodes: SceneNode[],
    private fixture: Fixture,
    private group: FixtureGroup,
  ) { }

  toPayload() {
    return { fixtureId: this.fixture.id, groupId: this.group.id };
  }

  execute() {
    if (!this.group.links.includes(this.fixture)) return;
    this.linkSnapshot = captureLinks(this.rootNodes);
    const oldParent = this.fixture.parent;
    this.restoreParent = oldParent;
    this.restoreIndex = oldParent ? oldParent.children.indexOf(this.fixture) : this.rootNodes.indexOf(this.fixture);

    this.group.removeLink(this.fixture);
    if (!oldParent && this.restoreIndex !== -1) this.rootNodes.splice(this.restoreIndex, 1);
    this.group.addChild(this.fixture);
    if (oldParent && !isMemberOf(this.fixture, oldParent)) oldParent.addLink(this.fixture);
    pruneRedundantLinks([this.fixture]);
  }

  undo() {
    if (this.restoreIndex === -1) return;
    this.fixture.parent?.removeChild(this.fixture);
    if (this.restoreParent) {
      this.restoreParent.insertChildAt(this.fixture, this.restoreIndex);
    } else {
      this.rootNodes.splice(Math.min(this.restoreIndex, this.rootNodes.length), 0, this.fixture);
      this.fixture.parent = null;
    }
    restoreLinks(this.linkSnapshot);
  }
}

registerCommand('MakePrimary', (payload, ctx) => {
  const group = findGroup(ctx.sceneNodes, payload.groupId);
  const [fixture] = findFixtures(ctx.sceneNodes, [payload.fixtureId]);
  if (!group || !fixture) return MISSING('MakePrimary');
  return new MakePrimaryCommand(ctx.sceneNodes, fixture, group);
});

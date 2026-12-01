import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';
import type { Fixture } from '~/utils/engine/core/fixture';
import {
  captureLinks,
  collectGroups,
  nonMembers,
  pruneRedundantLinks,
  restoreLinks,
  type LinkSnapshot,
} from '~/utils/engine/scene-tree';
import { type SerializableCommand, registerCommand } from './serializable-command';
import { indexPositions } from '~/utils/engine/id-index';
import { insertAscending, positionsInContainers, removeFromContainers } from '~/utils/engine/scene-tree-batch';

/** Which grouped nodes move into the new group and which only get linked. */
export interface GroupingPlan {
  move: SceneNode[];
  link: Fixture[];
}

/**
 * Ctrl+G rule (see `architecture/core-concepts.md`, "Linked membership"):
 * - all nodes share one parent → they all move (a plain/nested group, as before);
 * - otherwise a single fixture that already lives in a group is *linked*
 *   (keeps its primary group), groups and loose root fixtures move.
 * Nodes nested inside another grouped node are members already and dropped.
 * `linkIds` (replay) forces the recorded split instead of re-deriving it.
 */
export function planGrouping(nodes: readonly SceneNode[], linkIds?: readonly (string | number)[]): GroupingPlan {
  const set = new Set(nodes);
  const top = nodes.filter((n) => {
    for (let p = n.parent; p; p = p.parent) if (set.has(p)) return false;
    return true;
  });
  const linkIdSet = linkIds ? new Set(linkIds) : null;
  const isLinked = linkIdSet
    ? (n: SceneNode) => !(n instanceof FixtureGroup) && linkIdSet.has(n.id)
    : top.every(n => n.parent === top[0]?.parent)
      ? () => false
      : (n: SceneNode) => !(n instanceof FixtureGroup) && n.parent !== null;
  const plan: GroupingPlan = { move: [], link: [] };
  for (const n of top) {
    if (isLinked(n)) plan.link.push(n as Fixture);
    else plan.move.push(n);
  }
  return plan;
}

/**
 * Insert points of `nodes` as one block from `start` in `parent` (the
 * original loop's `start + i`; empty slots skipped, keeping their index).
 */
function blockPoints(nodes: readonly SceneNode[], parent: FixtureGroup | null, start: number) {
  return nodes.flatMap((node, i) => (node ? [{ node, parent, index: start + i }] : []));
}

/** Top-level (root) ancestor of a node. */
function rootAncestor(node: SceneNode): SceneNode {
  let n = node;
  while (n.parent) n = n.parent;
  return n;
}

export class GroupNodesCommand implements SerializableCommand {
  /**
   * No fixture's engine fields (placement, patch, channels) change: the
   * engine store's sync only re-checks the fixture list (see `touchedFixturesOf`).
   */
  touchedFixtures(): [] {
    return [];
  }

  readonly commandType = 'GroupNodes';
  description = 'Group Items';

  private restorePoints: { node: SceneNode, parent: FixtureGroup | null, index: number }[] = [];
  private linkSnapshot: LinkSnapshot = [];
  private plan: GroupingPlan;

  constructor(
    private rootNodes: SceneNode[],
    nodesToGroup: SceneNode[],
    private newGroup: FixtureGroup,
    linkIds?: (string | number)[],
  ) {
    this.plan = planGrouping(nodesToGroup, linkIds);
  }

  toPayload() {
    return {
      nodeIds: [...this.plan.move, ...this.plan.link].map(n => n.id),
      linkIds: this.plan.link.map(n => n.id),
      groupId: this.newGroup.id,
      groupName: this.newGroup.name,
    };
  }

  execute() {
    this.linkSnapshot = captureLinks(this.rootNodes);
    const { move, link } = this.plan;

    // 1. Record original locations BEFORE any removal (one pass per sibling
    //    list, same result as an `indexOf` per node)
    const placed = move.map(node => ({ node, parent: node.parent }));
    const indexes = positionsInContainers(this.rootNodes, placed);
    this.restorePoints = placed.map((p, i) => ({ ...p, index: indexes[i]! }));

    // 2. Where the group goes: where the first moved node was, or — when
    //    everything is linked — at the root right after the first linked
    //    fixture's top-level ancestor.
    const firstPoint = this.restorePoints[0];
    let anchorParent: FixtureGroup | null = null;
    let anchorIndex: number;
    if (firstPoint) {
      anchorParent = firstPoint.parent;
      anchorIndex = firstPoint.index;
    } else if (link[0]) {
      anchorIndex = this.rootNodes.indexOf(rootAncestor(link[0])) + 1;
    } else {
      return;
    }

    // 3. Move nodes out of their current locations into the new group
    removeFromContainers(this.rootNodes, this.restorePoints);
    for (const { node } of this.restorePoints) {
      this.newGroup.addChild(node);
    }

    // 4. Insert the group (clamped: the sibling list may have shrunk)
    if (anchorParent) {
      anchorParent.insertChildAt(this.newGroup, Math.min(anchorIndex, anchorParent.children.length));
    } else {
      this.rootNodes.splice(Math.min(anchorIndex, this.rootNodes.length), 0, this.newGroup);
    }

    // 5. Linked members keep their primary group
    this.newGroup.addLinks(nonMembers(this.newGroup, link));
    pruneRedundantLinks([this.newGroup]);
  }

  undo() {
    // 1. Remove the group
    if (this.newGroup.parent) {
      this.newGroup.parent.removeChild(this.newGroup);
    } else {
      const idx = this.rootNodes.indexOf(this.newGroup);
      if (idx !== -1) this.rootNodes.splice(idx, 1);
    }

    // 2. Clear out children safely (bulk `removeChild` of every child)
    const kids = this.newGroup.children;
    if (kids.length > 0) this.newGroup.removeChildren(new Set(kids));
    this.newGroup.setLinks([]);

    // 3. Restore children to original positions (ascending index rebuilds each list)
    const sortedPoints = [...this.restorePoints].sort((a, b) => a.index - b.index);
    insertAscending(this.rootNodes, sortedPoints, { insertChildAt: false, clampRoot: false, clampGroup: false, clampZero: false });
    restoreLinks(this.linkSnapshot);
  }
}

registerCommand('GroupNodes', (payload, ctx) => {
  function findNodes(ids: (string | number)[], nodes: SceneNode[]): SceneNode[] {
    const found: SceneNode[] = [];
    const wanted = new Set(ids);
    function walk(list: SceneNode[]) {
      for (const n of list) {
        if (wanted.has(n.id)) found.push(n);
        if (n instanceof FixtureGroup) walk(n.children);
      }
    }
    walk(nodes);
    return found;
  }
  const nodes = findNodes(payload.nodeIds, ctx.sceneNodes);
  const group = new FixtureGroup(payload.groupId, payload.groupName);
  return new GroupNodesCommand(ctx.sceneNodes, nodes, group, payload.linkIds ?? []);
});

/**
 * Dissolves a group: its children take its place in the parent (or root).
 * Linked members move up to the parent group as links. A fixture that lands
 * on the scene root but is linked into other groups "jumps" into the first of
 * them (sidebar order): that group becomes its new primary group.
 */
export class UngroupNodesCommand implements SerializableCommand {
  /**
   * No fixture's engine fields (placement, patch, channels) change: the
   * engine store's sync only re-checks the fixture list (see `touchedFixturesOf`).
   */
  touchedFixtures(): [] {
    return [];
  }

  readonly commandType = 'UngroupNodes';
  description = 'Ungroup Items';

  private parent: FixtureGroup | null = null;
  private restoreIndex: number = -1;
  private children: SceneNode[] = [];
  private linkSnapshot: LinkSnapshot = [];

  constructor(
    private rootNodes: SceneNode[],
    private groupToUngroup: FixtureGroup
  ) { }

  toPayload() {
    return { groupId: this.groupToUngroup.id };
  }

  execute() {
    this.linkSnapshot = captureLinks(this.rootNodes);
    this.parent = this.groupToUngroup.parent;
    this.children = [...this.groupToUngroup.children];
    const links = [...this.groupToUngroup.links];
    this.groupToUngroup.setLinks([]);

    if (this.parent) {
      this.restoreIndex = this.parent.children.indexOf(this.groupToUngroup);
      this.parent.removeChild(this.groupToUngroup);

      // Children take the group's place as one block: `insertChildAt` per
      // child detaches it from the group first — done in bulk up front.
      const target = this.parent;
      const points = blockPoints(this.children, target, this.restoreIndex);
      if (points.every(pt => pt.node.parent !== target)) {
        removeFromContainers(this.rootNodes, points.filter(pt => pt.node.parent).map(pt => ({ node: pt.node, parent: pt.node.parent })));
      }
      insertAscending(this.rootNodes, points, { insertChildAt: true, clampRoot: false, clampGroup: false, clampZero: false });
      // Links move up one level unless the fixture is a member there already.
      this.parent.addLinks(nonMembers(this.parent, links));
    } else {
      this.restoreIndex = this.rootNodes.indexOf(this.groupToUngroup);
      if (this.restoreIndex !== -1) this.rootNodes.splice(this.restoreIndex, 1);

      // Empty group out
      this.groupToUngroup.removeChildren(new Set(this.children));

      insertAscending(
        this.rootNodes,
        blockPoints(this.children, null, this.restoreIndex),
        { insertChildAt: false, clampRoot: false, clampGroup: false, clampZero: false },
      );
      this.promoteLinkedRootFixtures();
    }
  }

  /** Root-level former children that are linked elsewhere move into their first linked group. */
  private promoteLinkedRootFixtures() {
    // Sidebar position per group (first occurrence, like `indexOf`; -1 = absent).
    const order = indexPositions(collectGroups(this.rootNodes));
    const rank = (g: FixtureGroup) => order.get(g) ?? -1;
    // Decide first (promoting one child never changes another child's
    // parent or links), then do the root removals in one pass.
    const promoted: Array<{ child: Fixture; target: FixtureGroup }> = [];
    const seen = new Set<SceneNode>();
    for (const child of this.children) {
      // A repeated child was already promoted (has a parent) on its first visit.
      if (seen.has(child)) continue;
      seen.add(child);
      if (child instanceof FixtureGroup || child.parent || child.linkedIn.length === 0) continue;
      const target = [...child.linkedIn].sort((a, b) => rank(a) - rank(b))[0]!;
      promoted.push({ child, target });
    }
    removeFromContainers(this.rootNodes, promoted.map(p => ({ node: p.child, parent: null })));
    // Links and children of a target are independent lists: unlink in bulk
    // per target, then append the children in order (as `addChild` each).
    const unlink = new Map<FixtureGroup, Set<Fixture>>();
    for (const { child, target } of promoted) {
      let set = unlink.get(target);
      if (!set) unlink.set(target, set = new Set());
      set.add(child);
    }
    for (const [target, set] of unlink) target.removeLinks(set);
    for (const { child, target } of promoted) target.addChild(child);
  }

  undo() {
    // Take the children back from wherever they went (parent, root or a
    // promoted primary group) and put them back into the group — bulk
    // removal per list, then appended in order (as `addChild` per child).
    const distinct = new Set(this.children).size === this.children.length;
    if (distinct) {
      removeFromContainers(this.rootNodes, this.children.map(c => ({ node: c, parent: c.parent })));
      for (const child of this.children) this.groupToUngroup.addChild(child);
    } else {
      for (const child of this.children) {
        if (child.parent) {
          child.parent.removeChild(child);
        } else {
          const idx = this.rootNodes.indexOf(child);
          if (idx !== -1) this.rootNodes.splice(idx, 1);
        }
        this.groupToUngroup.addChild(child);
      }
    }

    // Reinsert group
    if (this.parent) {
      this.parent.insertChildAt(this.groupToUngroup, this.restoreIndex);
    } else {
      this.rootNodes.splice(this.restoreIndex, 0, this.groupToUngroup);
    }
    restoreLinks([...this.linkSnapshot]);
  }
}

registerCommand('UngroupNodes', (payload, ctx) => {
  function findGroup(id: string | number, nodes: SceneNode[]): FixtureGroup | null {
    for (const n of nodes) {
      if (n instanceof FixtureGroup) {
        if (n.id === id) return n;
        const found = findGroup(id, n.children);
        if (found) return found;
      }
    }
    return null;
  }
  const group = findGroup(payload.groupId, ctx.sceneNodes);
  if (!group) return { description: 'UngroupNodes (missing)', execute() {}, undo() {} };
  return new UngroupNodesCommand(ctx.sceneNodes, group);
});

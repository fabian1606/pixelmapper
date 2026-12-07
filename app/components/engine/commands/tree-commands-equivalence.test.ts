// @vitest-environment node
/**
 * Tree commands (group, ungroup, delete, move, link) and the bulk tree / link
 * helpers against the previous per-node implementation (kept verbatim below,
 * only here): random trees with nested groups and links must end in the
 * identical state (order, parents, links, back references) after execute,
 * undo and redo. Plus scaling at 100k fixtures / 2,000 × 170 heads.
 */
import { describe, expect, it } from 'vitest';
import { Fixture } from '~/utils/engine/core/fixture';
import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';
import { linearBudgetMs, makeLightFixtures, seededRandom, timeMs } from '~/utils/engine/perf-test-helpers';
import { pruneRedundantLinks, unlinkFixtures } from '~/utils/engine/scene-tree';
import { DeleteNodesCommand } from './delete-node-command';
import { GroupNodesCommand, UngroupNodesCommand } from './group-command';
import { AddLinksCommand } from './link-commands';
import { MoveNodesCommand } from './move-nodes-command';

// ═══ Previous implementation (reference only) ═════════════════════════════════

/** Old `FixtureGroup.setLinks` (an `addLink` per fixture). */
function oldSetLinks(group: FixtureGroup, fixtures: readonly Fixture[]) {
  for (const f of group.links) f.linkedIn = f.linkedIn.filter(g => g !== group);
  group.links = [];
  for (const f of fixtures) group.addLink(f);
}

/**
 * Scene tree traversal on the raw node arrays.
 *
 * Commands mutate `sceneNodes` in place (a `shallowRef`), so the store's
 * `flatFixtures` computed can be stale in the middle of a command or batch.
 * Code that runs there (batch children, change observation) walks the tree
 * directly with these helpers.
 */

/** All fixtures of a tree in scene order (groups expanded). */
function old_collectFixtures(nodes: readonly SceneNode[]): Fixture[] {
  const out: Fixture[] = [];
  const visit = (list: readonly SceneNode[]) => {
    for (const node of list) {
      if (node instanceof FixtureGroup) visit(node.children);
      else out.push(node);
    }
  };
  visit(nodes);
  return out;
}

/** Finds a fixture by id anywhere in the tree. */
function old_findFixtureInTree(nodes: readonly SceneNode[], id: string | number): Fixture | undefined {
  for (const node of nodes) {
    if (node instanceof FixtureGroup) {
      const hit = old_findFixtureInTree(node.children, id);
      if (hit) return hit;
    }
    else if (node.id === id) return node;
  }
  return undefined;
}

// ── Groups & linked membership ────────────────────────────

/** All groups of a tree, depth-first in sidebar order. */
function old_collectGroups(nodes: readonly SceneNode[]): FixtureGroup[] {
  const out: FixtureGroup[] = [];
  const visit = (list: readonly SceneNode[]) => {
    for (const node of list) {
      if (!(node instanceof FixtureGroup)) continue;
      out.push(node);
      visit(node.children);
    }
  };
  visit(nodes);
  return out;
}

/** `node` and its tree ancestors, innermost first. */
function old_selfAndAncestors(node: SceneNode): SceneNode[] {
  const out: SceneNode[] = [];
  for (let n: SceneNode | null = node; n; n = n.parent) out.push(n);
  return out;
}

/**
 * Every node whose selection covers `node`: the node itself, its tree
 * ancestors, and — for a fixture — each group it is linked into plus that
 * group's ancestors. Selecting any of them selects the fixture.
 */
function old_selectionCoverChain(node: SceneNode): SceneNode[] {
  const chain = old_selfAndAncestors(node);
  if (node instanceof FixtureGroup) return chain;
  for (const group of node.linkedIn) chain.push(...old_selfAndAncestors(group));
  return chain;
}

/** True when `node` is selected itself or through a (linked or ancestor) group. */
function old_isCoveredBySelection(node: SceneNode, selectedIds: ReadonlySet<string | number>): boolean {
  return old_selectionCoverChain(node).some(n => selectedIds.has(n.id));
}

/** True when `fixture` already belongs to `group` deep (tree or link), so a link would be redundant. */
function old_isMemberOf(fixture: Fixture, group: FixtureGroup): boolean {
  return group.getAllFixtures().includes(fixture);
}

/** Snapshot of every group's links, for undo of commands that change them. */
type OldLinkSnapshot = Array<[FixtureGroup, Fixture[]]>;

/**
 * Captures the links of all groups in `nodes` plus `extraGroups` (groups
 * that are about to leave the tree but must get their links back on undo).
 */
function old_captureLinks(nodes: readonly SceneNode[], extraGroups: readonly FixtureGroup[] = []): OldLinkSnapshot {
  const groups = new Set([...old_collectGroups(nodes), ...extraGroups]);
  return [...groups].map(g => [g, [...g.links]]);
}

/** Restores a `old_captureLinks` snapshot (back references included). */
function old_restoreLinks(snapshot: OldLinkSnapshot) {
  for (const [group, links] of snapshot) oldSetLinks(group, links);
}

/** Removes every link to the given fixtures (they are leaving the scene). */
function old_unlinkFixtures(fixtures: readonly Fixture[]) {
  for (const fixture of fixtures) {
    for (const group of [...fixture.linkedIn]) group.removeLink(fixture);
  }
}

/** Drops all links of the given groups (they are leaving the scene). */
function old_clearGroupLinks(groups: readonly FixtureGroup[]) {
  for (const group of groups) oldSetLinks(group, []);
}

/** Finds any node (fixture or group) by id anywhere in the tree. */
function old_findNodeInTree(nodes: readonly SceneNode[], id: string | number): SceneNode | undefined {
  for (const node of nodes) {
    if (node.id === id) return node;
    if (node instanceof FixtureGroup) {
      const hit = old_findNodeInTree(node.children, id);
      if (hit) return hit;
    }
  }
  return undefined;
}

/**
 * Removes links made redundant by the tree: a fixture linked into a group it
 * now lives in (or below). Call after moving nodes; covers moved groups'
 * fixtures too.
 */
function old_pruneRedundantLinks(nodes: readonly SceneNode[]) {
  for (const fixture of old_collectFixtures(nodes)) {
    for (const group of [...fixture.linkedIn]) {
      for (let n = fixture.parent; n; n = n.parent) {
        if (n === group) { group.removeLink(fixture); break; }
      }
    }
  }
}


/** Which grouped nodes move into the new group and which only get linked. */
interface OldGroupingPlan {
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
function old_planGrouping(nodes: readonly SceneNode[], linkIds?: readonly (string | number)[]): OldGroupingPlan {
  const set = new Set(nodes);
  const top = nodes.filter((n) => {
    for (let p = n.parent; p; p = p.parent) if (set.has(p)) return false;
    return true;
  });
  const isLinked = linkIds
    ? (n: SceneNode) => !(n instanceof FixtureGroup) && linkIds.includes(n.id)
    : top.every(n => n.parent === top[0]?.parent)
      ? () => false
      : (n: SceneNode) => !(n instanceof FixtureGroup) && n.parent !== null;
  const plan: OldGroupingPlan = { move: [], link: [] };
  for (const n of top) {
    if (isLinked(n)) plan.link.push(n as Fixture);
    else plan.move.push(n);
  }
  return plan;
}

/** Top-level (root) ancestor of a node. */
function old_rootAncestor(node: SceneNode): SceneNode {
  let n = node;
  while (n.parent) n = n.parent;
  return n;
}

class OldGroupNodesCommand  {
  readonly commandType = 'GroupNodes';
  description = 'Group Items';

  private restorePoints: { node: SceneNode, parent: FixtureGroup | null, index: number }[] = [];
  private linkSnapshot: OldLinkSnapshot = [];
  private plan: OldGroupingPlan;

  constructor(
    private rootNodes: SceneNode[],
    nodesToGroup: SceneNode[],
    private newGroup: FixtureGroup,
    linkIds?: (string | number)[],
  ) {
    this.plan = old_planGrouping(nodesToGroup, linkIds);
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
    this.linkSnapshot = old_captureLinks(this.rootNodes);
    const { move, link } = this.plan;

    // 1. Record original locations BEFORE any removal
    this.restorePoints = move.map(node => {
      const parent = node.parent;
      const index = parent ? parent.children.indexOf(node) : this.rootNodes.indexOf(node);
      return { node, parent, index };
    });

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
      anchorIndex = this.rootNodes.indexOf(old_rootAncestor(link[0])) + 1;
    } else {
      return;
    }

    // 3. Move nodes out of their current locations into the new group
    for (const { node, parent } of this.restorePoints) {
      if (parent) {
        parent.removeChild(node);
      } else {
        const idx = this.rootNodes.indexOf(node);
        if (idx !== -1) this.rootNodes.splice(idx, 1);
      }
    }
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
    for (const fixture of link) {
      if (!old_isMemberOf(fixture, this.newGroup)) this.newGroup.addLink(fixture);
    }
    old_pruneRedundantLinks([this.newGroup]);
  }

  undo() {
    // 1. Remove the group
    if (this.newGroup.parent) {
      this.newGroup.parent.removeChild(this.newGroup);
    } else {
      const idx = this.rootNodes.indexOf(this.newGroup);
      if (idx !== -1) this.rootNodes.splice(idx, 1);
    }

    // 2. Clear out children safely
    while (this.newGroup.children.length > 0) {
      const child = this.newGroup.children[0];
      if (child) this.newGroup.removeChild(child);
      else break;
    }
    oldSetLinks(this.newGroup, []);

    // 3. Restore children to original positions (ascending index rebuilds each list)
    const sortedPoints = [...this.restorePoints].sort((a, b) => a.index - b.index);
    for (const pt of sortedPoints) {
      if (pt.parent) {
        pt.parent.children.splice(pt.index, 0, pt.node);
        pt.node.parent = pt.parent;
      } else {
        this.rootNodes.splice(pt.index, 0, pt.node);
        pt.node.parent = null;
      }
    }
    old_restoreLinks(this.linkSnapshot);
  }
}



/**
 * Dissolves a group: its children take its place in the parent (or root).
 * Linked members move up to the parent group as links. A fixture that lands
 * on the scene root but is linked into other groups "jumps" into the first of
 * them (sidebar order): that group becomes its new primary group.
 */
class OldUngroupNodesCommand  {
  readonly commandType = 'UngroupNodes';
  description = 'Ungroup Items';

  private parent: FixtureGroup | null = null;
  private restoreIndex: number = -1;
  private children: SceneNode[] = [];
  private linkSnapshot: OldLinkSnapshot = [];

  constructor(
    private rootNodes: SceneNode[],
    private groupToUngroup: FixtureGroup
  ) { }

  toPayload() {
    return { groupId: this.groupToUngroup.id };
  }

  execute() {
    this.linkSnapshot = old_captureLinks(this.rootNodes);
    this.parent = this.groupToUngroup.parent;
    this.children = [...this.groupToUngroup.children];
    const links = [...this.groupToUngroup.links];
    oldSetLinks(this.groupToUngroup, []);

    if (this.parent) {
      this.restoreIndex = this.parent.children.indexOf(this.groupToUngroup);
      this.parent.removeChild(this.groupToUngroup);

      for (let i = 0; i < this.children.length; i++) {
        const child = this.children[i];
        if (child) this.parent.insertChildAt(child, this.restoreIndex + i);
      }
      // Links move up one level unless the fixture is a member there already.
      for (const fixture of links) {
        if (!old_isMemberOf(fixture, this.parent)) this.parent.addLink(fixture);
      }
    } else {
      this.restoreIndex = this.rootNodes.indexOf(this.groupToUngroup);
      if (this.restoreIndex !== -1) this.rootNodes.splice(this.restoreIndex, 1);

      // Empty group out
      this.children.forEach(c => this.groupToUngroup.removeChild(c));

      for (let i = 0; i < this.children.length; i++) {
        const child = this.children[i];
        if (child) {
          this.rootNodes.splice(this.restoreIndex + i, 0, child);
          child.parent = null;
        }
      }
      this.promoteLinkedRootFixtures();
    }
  }

  /** Root-level former children that are linked elsewhere move into their first linked group. */
  private promoteLinkedRootFixtures() {
    const order = old_collectGroups(this.rootNodes);
    for (const child of this.children) {
      if (child instanceof FixtureGroup || child.parent || child.linkedIn.length === 0) continue;
      const target = [...child.linkedIn].sort((a, b) => order.indexOf(a) - order.indexOf(b))[0]!;
      target.removeLink(child);
      const idx = this.rootNodes.indexOf(child);
      if (idx !== -1) this.rootNodes.splice(idx, 1);
      target.addChild(child);
    }
  }

  undo() {
    // Take the children back from wherever they went (parent, root or a
    // promoted primary group) and put them back into the group.
    for (const child of this.children) {
      if (child.parent) {
        child.parent.removeChild(child);
      } else {
        const idx = this.rootNodes.indexOf(child);
        if (idx !== -1) this.rootNodes.splice(idx, 1);
      }
      this.groupToUngroup.addChild(child);
    }

    // Reinsert group
    if (this.parent) {
      this.parent.insertChildAt(this.groupToUngroup, this.restoreIndex);
    } else {
      this.rootNodes.splice(this.restoreIndex, 0, this.groupToUngroup);
    }
    old_restoreLinks([...this.linkSnapshot]);
  }
}




interface OldRestorePoint {
  node: SceneNode;
  parent: FixtureGroup | null;
  index: number;
}

/**
 * Undo/redo-capable command that removes one or more SceneNodes (Fixtures or FixtureGroups)
 * from the scene tree. Remembers the original parent + index for each so they can be 
 * restored precisely on undo.
 */
class OldDeleteNodesCommand  {
  readonly commandType = 'DeleteNodes';
  description = 'Delete Items';

  private restorePoints: OldRestorePoint[] = [];
  private linkSnapshot: OldLinkSnapshot = [];

  constructor(
    private rootNodes: SceneNode[],
    private nodesToDelete: SceneNode[]
  ) { }

  toPayload() {
    // Payload carries node IDs so the delete can be replayed (the snapshot
    // taken before execute is used to restore on undo during live sessions).
    return { nodeIds: this.nodesToDelete.map(n => n.id) };
  }

  execute() {
    this.linkSnapshot = old_captureLinks(this.rootNodes);
    // 1. Record original locations BEFORE any removal to ensure indices are correct
    this.restorePoints = this.nodesToDelete.map(node => {
      const parent = node.parent;
      const index = parent ? parent.children.indexOf(node) : this.rootNodes.indexOf(node);
      return { node, parent, index };
    });

    // 2. Remove nodes from current locations
    // We sort by index descending if they share a parent to avoid indexing issues,
    // but our group.removeChild handles it by reference, and splice for root is also safe
    // as long as we don't rely on the indices during the removal loop.
    for (const { node, parent } of this.restorePoints) {
      if (parent) {
        parent.removeChild(node);
      } else {
        const idx = this.rootNodes.indexOf(node);
        if (idx !== -1) this.rootNodes.splice(idx, 1);
      }
    }

    // 3. Links: deleted fixtures leave every group they were linked into,
    //    deleted groups drop their links (the snapshot brings both back).
    old_unlinkFixtures(old_collectFixtures(this.nodesToDelete));
    old_clearGroupLinks(old_collectGroups(this.nodesToDelete));
  }

  undo() {
    // 3. Restore nodes to original positions.
    // Important: restore in the original order or sort by index to reconstruct array properly.
    const sortedPoints = [...this.restorePoints].sort((a, b) => a.index - b.index);

    for (const pt of sortedPoints) {
      if (pt.parent) {
        pt.parent.insertChildAt(pt.node, pt.index);
      } else {
        const safeIndex = Math.min(pt.index, this.rootNodes.length);
        this.rootNodes.splice(safeIndex, 0, pt.node);
        pt.node.parent = null;
      }
    }
    old_restoreLinks(this.linkSnapshot);
  }
}




/** Original location of a moved node, recorded on execute for undo. */
interface OldRestorePoint {
  node: SceneNode;
  parent: FixtureGroup | null;
  index: number;
}

/** Sibling list a node lives in: its parent's children or the scene root. */
function old_siblingsOf(rootNodes: SceneNode[], parent: FixtureGroup | null): SceneNode[] {
  return parent ? parent.children : rootNodes;
}

/** Removes a node from wherever it currently sits (group or scene root). */
function old_detach(rootNodes: SceneNode[], node: SceneNode) {
  if (node.parent) {
    node.parent.removeChild(node);
    return;
  }
  const idx = rootNodes.indexOf(node);
  if (idx !== -1) rootNodes.splice(idx, 1);
}

/** Inserts a node into `parent` (or the scene root) at a clamped index. */
function old_attach(rootNodes: SceneNode[], node: SceneNode, parent: FixtureGroup | null, index: number) {
  const list = old_siblingsOf(rootNodes, parent);
  const safeIndex = Math.max(0, Math.min(index, list.length));
  if (parent) {
    parent.insertChildAt(node, safeIndex);
  } else {
    rootNodes.splice(safeIndex, 0, node);
    node.parent = null;
  }
}

/** True when `node` is `ancestor` itself or nested somewhere inside it. */
function old_isSelfOrDescendant(node: SceneNode | null, ancestor: SceneNode): boolean {
  for (let n: SceneNode | null = node; n; n = n.parent) {
    if (n === ancestor) return true;
  }
  return false;
}

/**
 * Moves scene nodes (fixtures or groups) to a new parent + index in the scene
 * tree — the sidebar's drag & drop (e.g. dropping a fixture onto a group).
 *
 * `targetIndex` is the insertion index in the target sibling list *after* the
 * moved nodes have been taken out of it, so callers don't have to correct for
 * nodes moved within the same list. Nodes keep the order they were passed in.
 */
class OldMoveNodesCommand  {
  readonly commandType = 'MoveNodes';
  description = 'Move Items';

  private restorePoints: OldRestorePoint[] = [];
  private linkSnapshot: OldLinkSnapshot = [];

  constructor(
    private rootNodes: SceneNode[],
    private nodes: SceneNode[],
    private targetParent: FixtureGroup | null,
    private targetIndex: number,
  ) {
    // A group can never be moved into itself or one of its descendants.
    this.nodes = nodes.filter(n => !old_isSelfOrDescendant(targetParent, n));
  }

  toPayload() {
    return {
      nodeIds: this.nodes.map(n => n.id),
      parentId: this.targetParent?.id ?? null,
      index: this.targetIndex,
    };
  }

  execute() {
    this.linkSnapshot = old_captureLinks(this.rootNodes);
    // 1. Record original locations before anything is removed.
    this.restorePoints = this.nodes.map(node => ({
      node,
      parent: node.parent,
      index: old_siblingsOf(this.rootNodes, node.parent).indexOf(node),
    }));

    // 2. Take all nodes out, then insert them as one contiguous block.
    for (const node of this.nodes) old_detach(this.rootNodes, node);
    this.nodes.forEach((node, i) => old_attach(this.rootNodes, node, this.targetParent, this.targetIndex + i));
    // 3. A fixture now living in (or below) a group it was linked into drops that link.
    old_pruneRedundantLinks(this.nodes);
  }

  undo() {
    for (const node of this.nodes) old_detach(this.rootNodes, node);
    // Ascending index order rebuilds each original sibling list correctly.
    const sorted = [...this.restorePoints].sort((a, b) => a.index - b.index);
    for (const pt of sorted) old_attach(this.rootNodes, pt.node, pt.parent, pt.index);
    old_restoreLinks(this.linkSnapshot);
  }
}



/** Links fixtures into `group` at `index`; fixtures that are members already are skipped. */
class OldAddLinksCommand  {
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
    this.added = this.fixtures.filter(f => !old_isMemberOf(f, this.group));
    this.added.forEach((f, i) => this.group.addLink(f, this.index + i));
  }

  undo() {
    for (const f of this.added) this.group.removeLink(f);
  }
}




// ═══ Harness ══════════════════════════════════════════════════════════════════

/** Random scene: nested groups, loose root fixtures, random links. */
function randomScene(seed: number, size: number) {
  const r = seededRandom(seed);
  const fixtures = makeLightFixtures(size, 's');
  const groups: FixtureGroup[] = [];
  const root: SceneNode[] = [];
  let i = 0;
  let g = 0;
  const fill = (group: FixtureGroup, depth: number) => {
    const n = Math.floor(r() * 6);
    for (let k = 0; k < n && i < fixtures.length; k++) {
      if (depth < 2 && r() < 0.25) {
        const inner = new FixtureGroup(`g${g++}`, `G${g}`);
        groups.push(inner);
        group.addChild(inner);
        fill(inner, depth + 1);
      } else {
        group.addChild(fixtures[i++]!);
      }
    }
  };
  while (i < fixtures.length) {
    if (r() < 0.3) { root.push(fixtures[i++]!); continue; }
    const group = new FixtureGroup(`g${g++}`, `G${g}`);
    groups.push(group);
    root.push(group);
    fill(group, 0);
  }
  for (let k = 0; k < size / 3; k++) {
    const group = groups[Math.floor(r() * groups.length)];
    const f = fixtures[Math.floor(r() * fixtures.length)]!;
    if (group && f.parent !== group) group.addLink(f);
  }
  return { root, fixtures, groups, r };
}

/** Every node of a tree (pre-order). */
function allNodes(root: SceneNode[]): SceneNode[] {
  const out: SceneNode[] = [];
  const visit = (list: SceneNode[]) => {
    for (const n of list) {
      out.push(n);
      if (n instanceof FixtureGroup) visit(n.children);
    }
  };
  visit(root);
  return out;
}

/** Full comparable state: tree, parents, links and back references of every known node. */
function snapshot(root: SceneNode[], fixtures: Fixture[], groups: FixtureGroup[]) {
  const tree = (list: SceneNode[]): unknown => list.map(n => (n instanceof FixtureGroup ? [n.id, tree(n.children)] : n.id));
  return {
    tree: tree(root),
    parents: [...fixtures, ...groups].map(n => [n.id, n.parent?.id ?? null]),
    links: groups.map(g => [g.id, g.links.map(f => f.id)]),
    linkedIn: fixtures.map(f => [f.id, f.linkedIn.map(g => g.id)]),
  };
}

/** Random pick of nodes from a scene (by id, so both twins pick the same ones). */
function pickIds(nodes: SceneNode[], r: () => number, p: number): (string | number)[] {
  return nodes.filter(() => r() < p).map(n => n.id);
}

/** Resolves ids in a twin scene. */
function byIds(root: SceneNode[], ids: (string | number)[]): SceneNode[] {
  const map = new Map(allNodes(root).map(n => [n.id, n]));
  return ids.map(id => map.get(id)!).filter(Boolean);
}

type Cmd = { execute(): void; undo(): void };

/**
 * Builds twin scenes from one seed, applies `make` (old on A, new on B) and
 * compares the state after execute, undo and redo.
 */
function twin(seed: number, size: number, make: (scene: ReturnType<typeof randomScene>, which: 'old' | 'new', r: () => number) => Cmd | null) {
  const a = randomScene(seed, size);
  const b = randomScene(seed, size);
  const ra = seededRandom(seed * 7 + 1);
  const rb = seededRandom(seed * 7 + 1);
  const ca = make(a, 'old', ra);
  const cb = make(b, 'new', rb);
  if (!ca || !cb) return;
  const snap = (s: typeof a) => snapshot(s.root, s.fixtures, [...s.groups, ...allNodes(s.root).filter((n): n is FixtureGroup => n instanceof FixtureGroup && !s.groups.includes(n))]);
  expect(snap(b)).toEqual(snap(a));
  ca.execute(); cb.execute();
  expect(snap(b)).toEqual(snap(a));
  ca.undo(); cb.undo();
  expect(snap(b)).toEqual(snap(a));
  ca.execute(); cb.execute();
  expect(snap(b)).toEqual(snap(a));
  ca.undo(); cb.undo();
  expect(snap(b)).toEqual(snap(a));
}

// ═══ Equivalence ══════════════════════════════════════════════════════════════

describe('tree commands equal the per-node implementation', () => {
  const ROUNDS = 150;

  it('DeleteNodes', () => {
    for (let seed = 1; seed <= ROUNDS; seed++) {
      twin(seed, 40, (s, which, r) => {
        const ids = pickIds(allNodes(s.root), r, 0.2);
        const nodes = byIds(s.root, ids);
        return which === 'old' ? new OldDeleteNodesCommand(s.root, nodes) : new DeleteNodesCommand(s.root, nodes);
      });
    }
  }, 120_000);

  it('GroupNodes', () => {
    for (let seed = 1; seed <= ROUNDS; seed++) {
      twin(seed, 40, (s, which, r) => {
        const ids = pickIds(allNodes(s.root), r, seed % 3 === 0 ? 0.6 : 0.15);
        const nodes = byIds(s.root, ids);
        if (nodes.length === 0) return null;
        const group = new FixtureGroup('new', 'New');
        s.groups.push(group);
        return which === 'old' ? new OldGroupNodesCommand(s.root, nodes, group) : new GroupNodesCommand(s.root, nodes, group);
      });
    }
  }, 120_000);

  it('GroupNodes with recorded link ids (replay)', () => {
    for (let seed = 1; seed <= ROUNDS; seed++) {
      twin(seed, 40, (s, which, r) => {
        const ids = pickIds(allNodes(s.root), r, 0.3);
        const nodes = byIds(s.root, ids);
        if (nodes.length === 0) return null;
        const linkIds = ids.filter(() => r() < 0.5);
        const group = new FixtureGroup('new', 'New');
        s.groups.push(group);
        return which === 'old' ? new OldGroupNodesCommand(s.root, nodes, group, linkIds) : new GroupNodesCommand(s.root, nodes, group, linkIds);
      });
    }
  }, 120_000);

  it('UngroupNodes (root and nested groups)', () => {
    for (let seed = 1; seed <= ROUNDS; seed++) {
      twin(seed, 40, (s, which, r) => {
        const groups = allNodes(s.root).filter((n): n is FixtureGroup => n instanceof FixtureGroup);
        const group = groups[Math.floor(r() * groups.length)];
        if (!group) return null;
        return which === 'old' ? new OldUngroupNodesCommand(s.root, group) : new UngroupNodesCommand(s.root, group);
      });
    }
  }, 120_000);

  it('MoveNodes (any target, any index incl. out of range)', () => {
    for (let seed = 1; seed <= ROUNDS; seed++) {
      twin(seed, 40, (s, which, r) => {
        const all = allNodes(s.root);
        const nodes = byIds(s.root, pickIds(all, r, 0.2));
        const groups = all.filter((n): n is FixtureGroup => n instanceof FixtureGroup);
        const target = r() < 0.3 ? null : groups[Math.floor(r() * groups.length)] ?? null;
        const index = Math.floor(r() * 12) - 2;
        return which === 'old' ? new OldMoveNodesCommand(s.root, nodes, target, index) : new MoveNodesCommand(s.root, nodes, target, index);
      });
    }
  }, 120_000);

  it('AddLinks (any index incl. negative and past the end, duplicates)', () => {
    for (let seed = 1; seed <= ROUNDS; seed++) {
      twin(seed, 40, (s, which, r) => {
        const groups = allNodes(s.root).filter((n): n is FixtureGroup => n instanceof FixtureGroup);
        const group = groups[Math.floor(r() * groups.length)];
        if (!group) return null;
        const fixtures = byIds(s.root, pickIds(s.fixtures, r, 0.3)) as Fixture[];
        if (fixtures[0] && r() < 0.3) fixtures.push(fixtures[0]);
        const index = r() < 0.5 ? group.links.length : Math.floor(r() * (group.links.length + 4)) - 2;
        return which === 'old' ? new OldAddLinksCommand(group, fixtures, index) : new AddLinksCommand(group, fixtures, index);
      });
    }
  }, 120_000);

  it('unlinkFixtures / pruneRedundantLinks', () => {
    for (let seed = 1; seed <= ROUNDS; seed++) {
      const a = randomScene(seed, 40);
      const b = randomScene(seed, 40);
      // Make some links redundant: link fixtures into their own ancestors.
      for (const s of [a, b]) {
        const r = seededRandom(seed);
        for (const f of s.fixtures) if (f.parent?.parent && r() < 0.3) f.parent.parent.addLink(f);
      }
      old_pruneRedundantLinks(a.root);
      pruneRedundantLinks(b.root);
      expect(snapshot(b.root, b.fixtures, b.groups)).toEqual(snapshot(a.root, a.fixtures, a.groups));
      const r1 = seededRandom(seed + 99);
      const r2 = seededRandom(seed + 99);
      old_unlinkFixtures(a.fixtures.filter(() => r1() < 0.4));
      unlinkFixtures(b.fixtures.filter(() => r2() < 0.4));
      expect(snapshot(b.root, b.fixtures, b.groups)).toEqual(snapshot(a.root, a.fixtures, a.groups));
    }
  }, 120_000);
});

// ═══ Scaling ══════════════════════════════════════════════════════════════════

describe('tree commands scale linearly', () => {
  /** 100k loose root fixtures, a few linked into one big group. */
  function flatScene(n: number) {
    const fixtures = makeLightFixtures(n, 'f');
    const root: SceneNode[] = [...fixtures];
    return { root, fixtures };
  }

  it('group / delete / move 100k root fixtures and undo', () => {
    const { root, fixtures } = flatScene(100_000);
    const budget = linearBudgetMs(fixtures.length);
    const t: Record<string, number> = {};
    const group = new FixtureGroup('all', 'All');
    const g = new GroupNodesCommand(root, fixtures, group);
    t.group = timeMs(() => g.execute());
    expect(root).toEqual([group]);
    t.groupUndo = timeMs(() => g.undo());
    expect(root.length).toBe(100_000);
    const del = new DeleteNodesCommand(root, fixtures.filter((_, i) => i % 2 === 0));
    t.delete = timeMs(() => del.execute());
    expect(root.length).toBe(50_000);
    t.deleteUndo = timeMs(() => del.undo());
    expect(root[0]).toBe(fixtures[0]);
    const target = new FixtureGroup('t', 'T');
    root.push(target);
    const mv = new MoveNodesCommand(root, fixtures.slice(10_000), target, 0);
    t.move = timeMs(() => mv.execute());
    expect(target.children.length).toBe(90_000);
    t.moveUndo = timeMs(() => mv.undo());
    expect(root[99_999]).toBe(fixtures[99_999]);
    // Old reference on a slice (quadratic in the number of moved nodes).
    const small = flatScene(10_000);
    t.oldGroup10k = timeMs(() => new OldGroupNodesCommand(small.root, small.fixtures, new FixtureGroup('o', 'O')).execute());
    console.info(`[perf] tree 100k root fixtures (ms): ${Object.entries(t).map(([k, v]) => `${k} ${v.toFixed(0)}`).join(', ')}`);
    for (const [k, v] of Object.entries(t)) if (!k.startsWith('old')) expect(v, k).toBeLessThan(budget);
  }, 300_000);

  it('ungroup a 100k group at the root and inside a group, and undo', () => {
    const fixtures = makeLightFixtures(100_000, 'f');
    const big = new FixtureGroup('big', 'Big');
    for (const f of fixtures) big.addChild(f);
    const outer = new FixtureGroup('outer', 'Outer');
    const root: SceneNode[] = [big, outer];
    const budget = linearBudgetMs(fixtures.length);
    const t: Record<string, number> = {};
    const u1 = new UngroupNodesCommand(root, big);
    t.ungroupRoot = timeMs(() => u1.execute());
    expect(root.length).toBe(100_001);
    t.ungroupRootUndo = timeMs(() => u1.undo());
    expect(root).toEqual([big, outer]);
    outer.addChild(big);
    root.splice(0, 1);
    const u2 = new UngroupNodesCommand(root, big);
    t.ungroupNested = timeMs(() => u2.execute());
    expect(outer.children.length).toBe(100_000);
    t.ungroupNestedUndo = timeMs(() => u2.undo());
    expect(outer.children).toEqual([big]);
    console.info(`[perf] ungroup 100k (ms): ${Object.entries(t).map(([k, v]) => `${k} ${v.toFixed(0)}`).join(', ')}`);
    for (const [k, v] of Object.entries(t)) expect(v, k).toBeLessThan(budget);
  }, 300_000);

  it('2,000 strips × 170 heads: link everything into one group, delete half the strips, undo', () => {
    const fixtures = makeLightFixtures(2_000 * 170, 'h');
    const strips: FixtureGroup[] = [];
    for (let s = 0; s < 2_000; s++) {
      const strip = new FixtureGroup(`s${s}`, `Strip ${s}`);
      for (let h = 0; h < 170; h++) strip.addChild(fixtures[s * 170 + h]!);
      strips.push(strip);
    }
    const front = new FixtureGroup('front', 'Front');
    const root: SceneNode[] = [...strips, front];
    const budget = linearBudgetMs(fixtures.length);
    const t: Record<string, number> = {};
    const link = new AddLinksCommand(front, fixtures, 0);
    t.link = timeMs(() => link.execute());
    expect(front.links.length).toBe(fixtures.length);
    const del = new DeleteNodesCommand(root, strips.filter((_, i) => i % 2 === 0));
    t.delete = timeMs(() => del.execute());
    expect(front.links.length).toBe(fixtures.length / 2);
    t.deleteUndo = timeMs(() => del.undo());
    expect(front.links.length).toBe(fixtures.length);
    t.linkUndo = timeMs(() => link.undo());
    expect(front.links.length).toBe(0);
    console.info(`[perf] 2,000 × 170 heads (ms): ${Object.entries(t).map(([k, v]) => `${k} ${v.toFixed(0)}`).join(', ')}`);
    for (const [k, v] of Object.entries(t)) expect(v, k).toBeLessThan(budget);
  }, 300_000);
});

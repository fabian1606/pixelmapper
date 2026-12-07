/**
 * Scene tree traversal on the raw node arrays.
 *
 * Commands mutate `sceneNodes` in place (a `shallowRef`), so the store's
 * `flatFixtures` computed can be stale in the middle of a command or batch.
 * Code that runs there (batch children, change observation) walks the tree
 * directly with these helpers.
 */
import type { Fixture } from './core/fixture';
import { FixtureGroup, type SceneNode } from './core/group';

/** All fixtures of a tree in scene order (groups expanded). */
export function collectFixtures(nodes: readonly SceneNode[]): Fixture[] {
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
export function findFixtureInTree(nodes: readonly SceneNode[], id: string | number): Fixture | undefined {
  for (const node of nodes) {
    if (node instanceof FixtureGroup) {
      const hit = findFixtureInTree(node.children, id);
      if (hit) return hit;
    }
    else if (node.id === id) return node;
  }
  return undefined;
}

// ── Groups & linked membership ────────────────────────────

/** All groups of a tree, depth-first in sidebar order. */
export function collectGroups(nodes: readonly SceneNode[]): FixtureGroup[] {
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
function selfAndAncestors(node: SceneNode): SceneNode[] {
  const out: SceneNode[] = [];
  for (let n: SceneNode | null = node; n; n = n.parent) out.push(n);
  return out;
}

/**
 * Every node whose selection covers `node`: the node itself, its tree
 * ancestors, and — for a fixture — each group it is linked into plus that
 * group's ancestors. Selecting any of them selects the fixture.
 */
export function selectionCoverChain(node: SceneNode): SceneNode[] {
  const chain = selfAndAncestors(node);
  if (node instanceof FixtureGroup) return chain;
  for (const group of node.linkedIn) chain.push(...selfAndAncestors(group));
  return chain;
}

/** True when `node` is selected itself or through a (linked or ancestor) group. */
export function isCoveredBySelection(node: SceneNode, selectedIds: ReadonlySet<string | number>): boolean {
  // Same nodes as `selectionCoverChain`, walked without building the array:
  // this runs once per fixture on every selection-dependent scan.
  if (selectedIds.size === 0) return false;
  for (let n: SceneNode | null = node; n; n = n.parent) if (selectedIds.has(n.id)) return true;
  if (node instanceof FixtureGroup) return false;
  for (const group of node.linkedIn) {
    for (let n: SceneNode | null = group; n; n = n.parent) if (selectedIds.has(n.id)) return true;
  }
  return false;
}

/** True when `fixture` already belongs to `group` deep (tree or link), so a link would be redundant. */
export function isMemberOf(fixture: Fixture, group: FixtureGroup): boolean {
  return group.getAllFixtures().includes(fixture);
}

/**
 * The fixtures a loop of `if (!isMemberOf(f, group)) group.addLink(f)` would
 * link, in order: not yet a member of `group` (deep), each once. One member
 * set instead of a `getAllFixtures()` per fixture.
 */
export function nonMembers(group: FixtureGroup, fixtures: Iterable<Fixture>): Fixture[] {
  const members = new Set(group.getAllFixtures());
  const out: Fixture[] = [];
  for (const f of fixtures) {
    if (members.has(f)) continue;
    members.add(f);
    out.push(f);
  }
  return out;
}

/** Snapshot of every group's links, for undo of commands that change them. */
export type LinkSnapshot = Array<[FixtureGroup, Fixture[]]>;

/**
 * Captures the links of all groups in `nodes` plus `extraGroups` (groups
 * that are about to leave the tree but must get their links back on undo).
 */
export function captureLinks(nodes: readonly SceneNode[], extraGroups: readonly FixtureGroup[] = []): LinkSnapshot {
  const groups = new Set([...collectGroups(nodes), ...extraGroups]);
  return [...groups].map(g => [g, [...g.links]]);
}

/** Restores a `captureLinks` snapshot (back references included). */
export function restoreLinks(snapshot: LinkSnapshot) {
  for (const [group, links] of snapshot) group.setLinks(links);
}

/**
 * Removes every link to the given fixtures (they are leaving the scene).
 * Collected per group and removed in one pass per group (same end state as
 * a `removeLink` per fixture and group, without the per-link scans).
 */
export function unlinkFixtures(fixtures: readonly Fixture[]) {
  const byGroup = new Map<FixtureGroup, Set<Fixture>>();
  for (const fixture of fixtures) {
    for (const group of fixture.linkedIn) {
      let set = byGroup.get(group);
      if (!set) byGroup.set(group, set = new Set());
      set.add(fixture);
    }
  }
  for (const [group, set] of byGroup) group.removeLinks(set);
}

/** Drops all links of the given groups (they are leaving the scene). */
export function clearGroupLinks(groups: readonly FixtureGroup[]) {
  for (const group of groups) group.setLinks([]);
}

/** Finds any node (fixture or group) by id anywhere in the tree. */
export function findNodeInTree(nodes: readonly SceneNode[], id: string | number): SceneNode | undefined {
  for (const node of nodes) {
    if (node.id === id) return node;
    if (node instanceof FixtureGroup) {
      const hit = findNodeInTree(node.children, id);
      if (hit) return hit;
    }
  }
  return undefined;
}

/**
 * id → node over the whole tree, first match in `findNodeInTree` order
 * (pre-order: a node before its children). For many lookups in one
 * operation instead of one tree walk per id.
 */
export function indexNodesById(nodes: readonly SceneNode[]): Map<string | number, SceneNode> {
  const map = new Map<string | number, SceneNode>();
  const visit = (list: readonly SceneNode[]) => {
    for (const node of list) {
      if (!map.has(node.id)) map.set(node.id, node);
      if (node instanceof FixtureGroup) visit(node.children);
    }
  };
  visit(nodes);
  return map;
}

/**
 * Removes links made redundant by the tree: a fixture linked into a group it
 * now lives in (or below). Call after moving nodes; covers moved groups'
 * fixtures too.
 */
export function pruneRedundantLinks(nodes: readonly SceneNode[]) {
  // Collect first, then one bulk removal per group (same end state as a
  // `removeLink` per redundant link, without the per-link scans).
  const byGroup = new Map<FixtureGroup, Set<Fixture>>();
  for (const fixture of collectFixtures(nodes)) {
    for (const group of fixture.linkedIn) {
      for (let n = fixture.parent; n; n = n.parent) {
        if (n !== group) continue;
        let set = byGroup.get(group);
        if (!set) byGroup.set(group, set = new Set());
        set.add(fixture);
        break;
      }
    }
  }
  for (const [group, set] of byGroup) group.removeLinks(set);
}

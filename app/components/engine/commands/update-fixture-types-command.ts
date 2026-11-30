import type { Command } from '../composables/use-history';
import type { SceneNode } from '~/utils/engine/core/group';
import { FixtureGroup } from '~/utils/engine/core/group';
import type { Fixture } from '~/utils/engine/core/fixture';

export class UpdateFixtureTypesCommand implements Command {
  name = 'Update Fixture Types';
  description = 'Updated the profile type for existing fixture instances.';

  constructor(
    private sceneNodes: SceneNode[],
    private oldFixtures: Fixture[],
    private newFixtures: Fixture[]
  ) {}

  execute() {
    this.swap(this.oldFixtures, this.newFixtures);
  }

  undo() {
    this.swap(this.newFixtures, this.oldFixtures);
  }

  private swap(from: Fixture[], to: Fixture[]) {
    // Bulk path (one tree walk, one pass per link group) when the per-fixture
    // replacements are independent; otherwise the per-fixture sequence.
    if (replaceAllInTree(this.sceneNodes, from, to)) {
      transferAllLinks(from, to);
      return;
    }
    for (let i = 0; i < from.length; i++) {
      this.replaceNodeInTree(this.sceneNodes, from[i]!.id, to[i]!);
      transferLinks(from[i]!, to[i]!);
    }
  }

  private replaceNodeInTree(nodes: SceneNode[], id: string | number, newNode: SceneNode): boolean {
    for (let i = 0; i < nodes.length; i++) {
      if (nodes[i]!.id === id) {
        nodes[i] = newNode;
        return true;
      }
      if (nodes[i] instanceof FixtureGroup) {
        if (this.replaceNodeInTree((nodes[i] as FixtureGroup).children, id, newNode)) {
          return true;
        }
      }
    }
    return false;
  }
}

/**
 * Hands the group links of `from` over to its replacement `to`, keeping each
 * link's position, so a fixture swapped for a new instance stays a linked
 * member of the same groups.
 */
function transferLinks(from: Fixture, to: Fixture) {
  for (const group of [...from.linkedIn]) {
    const index = group.removeLink(from);
    if (index !== -1) group.addLink(to, index);
  }
}

/**
 * Replaces, for every i, the first node with id `from[i].id` (pre-order, as
 * `replaceNodeInTree`) by `to[i]` in one tree walk. Only when that equals the
 * per-fixture sequence: distinct `from` ids, no `to[i]` carrying another
 * `from` id, and every matched node a fixture (a replaced group would hide
 * later matches). Returns false (nothing changed) otherwise.
 */
function replaceAllInTree(nodes: SceneNode[], from: readonly Fixture[], to: readonly Fixture[]): boolean {
  const pending = new Map<string | number, number>();
  for (let i = 0; i < from.length; i++) {
    if (pending.has(from[i]!.id)) return false;
    pending.set(from[i]!.id, i);
  }
  for (let i = 0; i < to.length; i++) {
    const j = pending.get(to[i]!.id);
    if (j !== undefined && j !== i) return false;
  }
  // Phase 1: find the slots without mutating.
  const slots: Array<{ list: SceneNode[]; at: number; i: number }> = [];
  let ok = true;
  const walk = (list: SceneNode[]) => {
    for (let k = 0; k < list.length && ok; k++) {
      const node = list[k]!;
      const i = pending.get(node.id);
      if (i !== undefined) {
        if (node instanceof FixtureGroup) { ok = false; return; }
        pending.delete(node.id);
        slots.push({ list, at: k, i });
        continue;
      }
      if (node instanceof FixtureGroup) walk(node.children);
    }
  };
  walk(nodes);
  if (!ok) return false;
  // Phase 2: replace (array slots only, like `replaceNodeInTree`).
  for (const { list, at, i } of slots) list[at] = to[i]!;
  return true;
}

/**
 * `transferLinks(from[i], to[i])` for every i in one pass per link group.
 * Bulk only when each replacement is a fresh fixture (no links of its own,
 * distinct, not itself a `from`) and each `from` sits at most once in each
 * of its groups — then every link slot is simply swapped in place.
 * Otherwise the per-fixture sequence runs.
 */
function transferAllLinks(from: readonly Fixture[], to: readonly Fixture[]) {
  const replacement = new Map<Fixture, Fixture>();
  const targets = new Set<Fixture>();
  let fast = true;
  for (let i = 0; i < from.length && fast; i++) {
    const f = from[i]!, t = to[i]!;
    if (replacement.has(f) || targets.has(t) || t.linkedIn.length > 0) fast = false;
    replacement.set(f, t);
    targets.add(t);
  }
  for (const t of targets) if (replacement.has(t)) fast = false;
  const groups = new Set<FixtureGroup>();
  if (fast) {
    for (const f of from) for (const g of f.linkedIn) groups.add(g);
    for (const g of groups) {
      const seen = new Set<Fixture>();
      for (const l of g.links) {
        if (targets.has(l) || (replacement.has(l) && seen.has(l))) { fast = false; break; }
        if (replacement.has(l)) seen.add(l);
      }
      if (!fast) break;
    }
  }
  if (!fast) {
    for (let i = 0; i < from.length; i++) transferLinks(from[i]!, to[i]!);
    return;
  }
  // Swap the link slots of every group a `from` fixture is linked into.
  const swapped = new Map<FixtureGroup, Set<Fixture>>();
  for (const g of groups) {
    const done = new Set<Fixture>();
    g.links = g.links.map((l) => {
      const t = replacement.get(l);
      if (!t || !l.linkedIn.includes(g)) return l;
      done.add(l);
      return t;
    });
    swapped.set(g, done);
  }
  // Back references in the per-fixture order (groups in `from.linkedIn` order).
  for (let i = 0; i < from.length; i++) {
    const f = from[i]!, t = to[i]!;
    for (const g of [...f.linkedIn]) {
      if (!swapped.get(g)?.has(f)) continue;
      f.linkedIn = f.linkedIn.filter(x => x !== g);
      if (!t.linkedIn.includes(g)) t.linkedIn = [...t.linkedIn, g];
    }
  }
}

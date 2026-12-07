import type { Fixture } from './fixture';

export type SceneNode = Fixture | FixtureGroup;

/**
 * A logical container of fixtures and nested groups (the sidebar tree).
 *
 * Membership comes in two flavours (see `architecture/core-concepts.md`,
 * "Linked membership"):
 * - `children` — the tree. Every fixture lives in exactly one place; the
 *   group holding it is its *primary group* (`fixture.parent`). Canvas
 *   clicks, drilling, rendering and the engine's flat fixture list all
 *   follow this tree.
 * - `links` — fixtures that live elsewhere in the tree but are *also* members
 *   of this group (e.g. a bar in "Bars right" that is also in "Front").
 *   Links are references, never tree nodes, so code walking `children`
 *   never sees a fixture twice. Each linked fixture keeps a back reference
 *   in `fixture.linkedIn`; always change links through `addLink`,
 *   `removeLink` and `setLinks` so both sides stay in sync.
 */
export class FixtureGroup {
  id: string | number;
  name: string;
  children: SceneNode[];
  parent: FixtureGroup | null = null;
  expanded: boolean = true;
  /** Linked (secondary) members, in sidebar order. */
  links: Fixture[] = [];

  constructor(id: string | number, name: string = 'Group') {
    this.id = id;
    this.name = name;
    this.children = [];
  }

  addChild(node: SceneNode) {
    if (node.parent) {
      node.parent.removeChild(node);
    }
    this.children.push(node);
    node.parent = this;
  }

  removeChild(node: SceneNode) {
    this.children = this.children.filter(c => c !== node);
    if (node.parent === this) {
      node.parent = null;
    }
  }

  /**
   * Bulk `removeChild`: same end state as calling it for every node (in any
   * order), in one pass over `children` instead of one per node.
   */
  removeChildren(nodes: ReadonlySet<SceneNode>) {
    if (nodes.size === 0) return;
    this.children = this.children.filter(c => !nodes.has(c));
    for (const node of nodes) {
      if (node.parent === this) node.parent = null;
    }
  }

  insertChildAt(node: SceneNode, index: number) {
    if (node.parent) {
      node.parent.removeChild(node);
    }
    this.children.splice(index, 0, node);
    node.parent = this;
  }

  // ── Links ─────────────────────────────────────────────────────────────

  /** Links `fixture` into this group (no-op when already linked). */
  addLink(fixture: Fixture, index: number = this.links.length) {
    if (this.links.includes(fixture)) return;
    this.links.splice(Math.max(0, Math.min(index, this.links.length)), 0, fixture);
    if (!fixture.linkedIn.includes(this)) fixture.linkedIn = [...fixture.linkedIn, this];
  }

  /**
   * Bulk `addLink(f)` (append) for each fixture in order: same end state,
   * with one membership set instead of a `links` scan per fixture.
   */
  addLinks(fixtures: Iterable<Fixture>) {
    const linked = new Set(this.links);
    for (const fixture of fixtures) {
      if (linked.has(fixture)) continue;
      linked.add(fixture);
      this.links.push(fixture);
      if (!fixture.linkedIn.includes(this)) fixture.linkedIn = [...fixture.linkedIn, this];
    }
  }

  /**
   * Same end state as `fixtures.forEach((f, i) => this.addLink(f, index + i))`
   * in one pass: skipped (already linked) fixtures keep their slot in the
   * index count, so the inserted links land at strictly ascending positions
   * and one merge with the current links reproduces the per-link splices.
   * A negative `index` (clamped to 0 per link) runs the per-link loop.
   */
  insertLinksAt(fixtures: readonly Fixture[], index: number) {
    if (!(index >= 0)) {
      fixtures.forEach((f, i) => this.addLink(f, index + i));
      return;
    }
    const linked = new Set(this.links);
    const inserts: Array<{ fixture: Fixture; at: number }> = [];
    let length = this.links.length;
    fixtures.forEach((fixture, i) => {
      if (linked.has(fixture)) return;
      linked.add(fixture);
      inserts.push({ fixture, at: Math.min(index + i, length) });
      length++;
    });
    if (inserts.length === 0) return;
    const out: Fixture[] = [];
    let p = 0;
    for (const { fixture, at } of inserts) {
      while (out.length < at && p < this.links.length) out.push(this.links[p++]!);
      out.push(fixture);
    }
    while (p < this.links.length) out.push(this.links[p++]!);
    // In place, like the per-link `splice`.
    for (let i = 0; i < out.length; i++) this.links[i] = out[i]!;
    for (const { fixture } of inserts) {
      if (!fixture.linkedIn.includes(this)) fixture.linkedIn = [...fixture.linkedIn, this];
    }
  }

  /** Removes the link to `fixture`; returns its former index or -1. */
  removeLink(fixture: Fixture): number {
    const index = this.links.indexOf(fixture);
    if (index === -1) return -1;
    this.links = this.links.filter(f => f !== fixture);
    fixture.linkedIn = fixture.linkedIn.filter(g => g !== this);
    return index;
  }

  /**
   * Bulk `removeLink`: same end state as calling it for every fixture, in
   * one pass over `links` (fixtures that are not linked are left alone).
   */
  removeLinks(fixtures: ReadonlySet<Fixture>) {
    if (fixtures.size === 0) return;
    const removed: Fixture[] = [];
    const kept: Fixture[] = [];
    for (const f of this.links) (fixtures.has(f) ? removed : kept).push(f);
    if (removed.length === 0) return;
    this.links = kept;
    for (const f of removed) f.linkedIn = f.linkedIn.filter(g => g !== this);
  }

  /** Replaces all links at once (undo snapshots), keeping back references in sync. */
  setLinks(fixtures: readonly Fixture[]) {
    for (const f of this.links) f.linkedIn = f.linkedIn.filter(g => g !== this);
    this.links = [];
    this.addLinks(fixtures);
  }

  /** True when `fixture` is a member of this group, directly or via a link. */
  hasDirectMember(fixture: Fixture): boolean {
    return fixture.parent === this || this.links.includes(fixture);
  }

  /**
   * All member fixtures, deep: tree children, nested groups and linked
   * fixtures (of this group and of nested groups), each fixture once, in
   * sidebar order.
   */
  getAllFixtures(): Fixture[] {
    const seen = new Set<Fixture>();
    const fixtures: Fixture[] = [];
    const push = (f: Fixture) => {
      if (seen.has(f)) return;
      seen.add(f);
      fixtures.push(f);
    };
    const visit = (group: FixtureGroup) => {
      for (const child of group.children) {
        if (child instanceof FixtureGroup) visit(child);
        else push(child);
      }
      for (const linked of group.links) push(linked);
    };
    visit(this);
    return fixtures;
  }
}

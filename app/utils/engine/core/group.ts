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

  /** Removes the link to `fixture`; returns its former index or -1. */
  removeLink(fixture: Fixture): number {
    const index = this.links.indexOf(fixture);
    if (index === -1) return -1;
    this.links = this.links.filter(f => f !== fixture);
    fixture.linkedIn = fixture.linkedIn.filter(g => g !== this);
    return index;
  }

  /** Replaces all links at once (undo snapshots), keeping back references in sync. */
  setLinks(fixtures: readonly Fixture[]) {
    for (const f of this.links) f.linkedIn = f.linkedIn.filter(g => g !== this);
    this.links = [];
    for (const f of fixtures) this.addLink(f);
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

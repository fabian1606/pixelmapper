import { toRaw } from 'vue';
import type { Fixture } from '~/utils/engine/core/fixture';
import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';
import { serializeHead, type ProjectParts, type RestoredProject } from '~/utils/engine/serialize';
import { deserializeDoc } from './doc-deserialize';
import { FragmentCache } from './fragment-cache';
import type { FixtureFragment } from './fixture-fragment';
import type { DocGroup, DocNode, SnapshotDoc } from './snapshot-doc';

/**
 * Save / load of the live project as `SnapshotDoc`s, backed by the
 * per-fixture `FragmentCache` (one instance per engine store).
 *
 * - `capture()` builds the doc of the live state: the head is serialized,
 *   the tree is walked, every fixture contributes its cached fragment
 *   (re-serialized only when noted as changed).
 * - `deserialize(doc)` builds the live state of a doc and seeds the cache
 *   with the fragment every fixture came from; with `reuse`, live fixtures
 *   whose current fragment equals the doc's are kept instead of re-parsed
 *   (rebase: the state differs from the live one in a few fixtures).
 */

// ── Types ────────────────────────────────────────────────────────────────────

export interface LiveDocHost {
  /** The live project state. */
  parts(): ProjectParts;
  /** Flat fixture list of the live tree (pre-order). */
  fixtures(): readonly Fixture[];
}

// ── Live doc ─────────────────────────────────────────────────────────────────

export class LiveDoc {
  readonly cache = new FragmentCache();

  constructor(private readonly host: LiveDocHost) {}

  /** Notes changed fixtures (no argument = unknown = all). */
  note(fixtures?: Iterable<Fixture> | null): void {
    this.cache.note(fixtures);
  }

  /** Doc of the live state (synchronous; costs the noted changes + a tree walk). */
  capture(): SnapshotDoc {
    const parts = this.host.parts();
    const head = serializeHead(parts);
    const cache = this.cache;
    const walk = (nodes: readonly SceneNode[]): DocNode[] => {
      const out: DocNode[] = new Array(nodes.length);
      for (let i = 0; i < nodes.length; i++) {
        const node = toRaw(nodes[i]!);
        if (node instanceof FixtureGroup) {
          const group: DocGroup = {
            kind: 'group',
            id: node.id,
            name: node.name,
            expanded: node.expanded,
            ...(node.links.length ? { links: node.links.map(f => f.id) } : {}),
            children: walk(node.children),
          };
          out[i] = group;
        }
        else out[i] = cache.fragment(node as Fixture);
      }
      return out;
    };
    return { head, nodes: walk(parts.sceneNodes) };
  }

  /**
   * Rebuilds stale fragments until `deadline` (`performance.now()` value);
   * true when nothing is stale. Run in slices before `capture`.
   */
  prewarm(deadline: number): boolean {
    return this.cache.prewarm(this.host.fixtures(), deadline);
  }

  /** Re-verifies a rotating window of fixtures until `deadline` (missed hints). */
  scrub(deadline: number): number {
    return this.cache.scrub(this.host.fixtures(), deadline);
  }

  /**
   * Live state of `doc`; the cache is seeded with every fixture's fragment.
   * `reuse` keeps live fixtures whose current fragment equals the doc's.
   */
  deserialize(doc: SnapshotDoc, reuse = false): RestoredProject {
    const cache = this.cache;
    let byId: Map<string, Fixture> | null = null;
    const taken = new Set<Fixture>();
    /** Live fixture with an equal current fragment (each used once). */
    const reuseOf = (fragment: FixtureFragment): Fixture | undefined => {
      if (!byId) {
        byId = new Map();
        for (const f of this.host.fixtures()) {
          const key = String(toRaw(f).id);
          if (!byId.has(key)) byId.set(key, toRaw(f));
        }
      }
      const live = byId.get(String(fragment.id));
      if (!live || taken.has(live)) return undefined;
      const current = cache.current(live);
      if (!current || (current !== fragment && current.json !== fragment.json)) return undefined;
      taken.add(live);
      return live;
    };
    const restored = deserializeDoc(doc, {
      reuse: reuse ? reuseOf : undefined,
      loaded: (fixture, fragment, reused) => {
        if (reused) return;
        // Kind fixtures are rebuilt from their config on load: their live
        // serialization may differ from the stored one, so they stay stale.
        if (fixture.kind) cache.note([fixture]);
        else cache.seed(fixture, fragment);
      },
    });
    return restored;
  }
}

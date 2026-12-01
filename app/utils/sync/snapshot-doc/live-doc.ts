import { toRaw } from 'vue';
import type { Fixture } from '~/utils/engine/core/fixture';
import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';
import { serializeHead, type ProjectParts, type RestoredProject } from '~/utils/engine/serialize';
import { deserializeDoc, fixtureOfFragment } from './doc-deserialize';
import { FragmentCache } from './fragment-cache';
import { fixtureJson, makeFragment, type FixtureFragment } from './fixture-fragment';
import { forEachFragment, type DocGroup, type DocNode, type SnapshotDoc } from './snapshot-doc';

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

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * The fragment `fixture` serializes to right after it was parsed from
 * `stored`: `stored` itself when the text is equal (keeps its hash), else a
 * fresh one. Loading fills defaults (`rangeMin ?? 0`, `positionZ ?? 0`) and
 * rebuilds kind fixtures, so a stored text is not always a fixed point;
 * seeding the cache with the exact text keeps every later capture identical
 * to a fresh serialization.
 */
function exactFragment(fixture: Fixture, stored: FixtureFragment): FixtureFragment {
  const json = fixtureJson(fixture);
  return json === stored.json ? stored : makeFragment(fixture.id, json);
}

// ── Live doc ─────────────────────────────────────────────────────────────────

export class LiveDoc {
  readonly cache = new FragmentCache();
  /** Fixtures parsed ahead of an apply (`prepare`), consumed by `deserialize`. */
  private prepared = new WeakMap<FixtureFragment, { fixture: Fixture; exact: FixtureFragment }>();
  /** Resume state of `prepare` (doc and its fragments in order). */
  private preparing: { doc: SnapshotDoc; fragments: FixtureFragment[]; at: number } | null = null;

  constructor(private readonly host: LiveDocHost) {}

  /** While > 0, "unknown" notes are ignored (see `whileApplying`). */
  private applying = 0;

  /** Notes changed fixtures (no argument = unknown = all). */
  note(fixtures?: Iterable<Fixture> | null): void {
    if (!fixtures && this.applying > 0) return;
    this.cache.note(fixtures);
  }

  /**
   * Runs `fn` with "unknown" notes ignored: for calls whose unknown hint is
   * known not to change the model beyond named notes — the install of a
   * just-deserialized state (the cache is exactly what `deserialize` seeded)
   * and a change of the global bases (reaching the model only through
   * `bakeBase`, which names the fixtures). Notes naming fixtures still count.
   */
  whileApplying<T>(fn: () => T): T {
    this.applying++;
    try {
      return fn();
    }
    finally {
      this.applying--;
    }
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
   * Parses the fixtures of `doc` ahead of `deserialize(doc)` until
   * `deadline` (`performance.now()` value); true when all are parsed. Run in
   * slices before an apply (project open), so the synchronous apply only
   * assembles the tree. Fixtures equal to a live one are skipped (reused).
   */
  prepare(doc: SnapshotDoc, deadline: number): boolean {
    if (this.preparing?.doc !== doc) {
      const fragments: FixtureFragment[] = [];
      forEachFragment(doc.nodes, f => fragments.push(f));
      this.preparing = { doc, fragments, at: 0 };
    }
    const job = this.preparing;
    while (job.at < job.fragments.length) {
      if ((job.at & 31) === 0 && performance.now() >= deadline) return false;
      const fragment = job.fragments[job.at++]!;
      if (!this.prepared.has(fragment)) {
        const fixture = fixtureOfFragment(fragment);
        this.prepared.set(fragment, { fixture, exact: exactFragment(fixture, fragment) });
      }
    }
    this.preparing = null;
    return true;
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
    const prepared = this.prepared;
    /** A fixture parsed by `prepare` (each used once), else a live one. */
    const reuseAny = (fragment: FixtureFragment): Fixture | undefined => {
      const ready = prepared.get(fragment);
      if (ready) {
        prepared.delete(fragment);
        preparedHits.set(ready.fixture, ready.exact);
        return ready.fixture;
      }
      return reuse ? reuseOf(fragment) : undefined;
    };
    const preparedHits = new Map<Fixture, FixtureFragment>();
    const restored = deserializeDoc(doc, {
      reuse: reuseAny,
      loaded: (fixture, fragment, reused) => {
        // A live fixture keeps its cache entry; a prepared one is new.
        if (reused && !preparedHits.has(fixture)) return;
        cache.seed(fixture, preparedHits.get(fixture) ?? exactFragment(fixture, fragment));
      },
    });
    return restored;
  }
}

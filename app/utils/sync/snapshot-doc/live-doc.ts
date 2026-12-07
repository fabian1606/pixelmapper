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

// ── Incremental capture ──────────────────────────────────────────────────────

/** One node list of the last captured tree. */
interface ListMemo {
  /** The live list's nodes (raw), as captured. */
  src: SceneNode[];
  /** Doc nodes of `src` (shared with the docs handed out: never mutated). */
  out: DocNode[];
  /** Memo of each group's children, by index in `src`. */
  groups: Map<number, ListMemo>;
}

/** Doc group of a live group (children given). */
function docGroupOf(group: FixtureGroup, children: DocNode[]): DocGroup {
  return {
    kind: 'group',
    id: group.id,
    name: group.name,
    expanded: group.expanded,
    ...(group.links.length ? { links: group.links.map(f => f.id) } : {}),
    children,
  };
}

/** True when `doc` still describes the fields of `group` (children aside). */
function sameGroupFields(doc: DocGroup, group: FixtureGroup): boolean {
  if (doc.id !== group.id || doc.name !== group.name || doc.expanded !== group.expanded) return false;
  const links = group.links;
  const ids = doc.links;
  if (!ids) return links.length === 0;
  if (ids.length !== links.length) return false;
  for (let i = 0; i < links.length; i++) if (ids[i] !== links[i]!.id) return false;
  return true;
}

/** Full capture of a node list (every fixture's fragment from the cache), with its memo. */
function fullCapture(list: readonly SceneNode[], cache: FragmentCache): ListMemo {
  const src = toRaw(list as SceneNode[]);
  const out: DocNode[] = new Array(src.length);
  const groups = new Map<number, ListMemo>();
  const copy: SceneNode[] = new Array(src.length);
  for (let i = 0; i < src.length; i++) {
    const node = toRaw(src[i]!);
    copy[i] = node;
    if (node instanceof FixtureGroup) {
      const child = fullCapture(node.children, cache);
      groups.set(i, child);
      out[i] = docGroupOf(node, child.out);
    }
    else out[i] = cache.fragment(node as Fixture);
  }
  return { src: copy, out, groups };
}

/** True when every list of the tree holds the same nodes as captured in `memo`. */
function sameTree(list: readonly SceneNode[], memo: ListMemo): boolean {
  const src = toRaw(list as SceneNode[]);
  const was = memo.src;
  if (src.length !== was.length) return false;
  for (let i = 0; i < src.length; i++) if (src[i] !== was[i]) return false;
  for (const [i, child] of memo.groups) {
    if (!sameTree((was[i] as FixtureGroup).children, child)) return false;
  }
  return true;
}

/** Changed fixtures per list memo above which the list gets a position map instead of `indexOf` scans. */
const SCAN_LIMIT = 16;

/**
 * Doc nodes of the live tree when it has the same structure as `memo`
 * (same lists of the same nodes): the memo's nodes with the fragments of
 * `changes` replaced and group fields refreshed (copy on write, the memo
 * follows). Null when the structure changed (full capture needed).
 */
function patchCapture(root: readonly SceneNode[], memo: ListMemo, changes: ReadonlySet<Fixture>, cache: FragmentCache): DocNode[] | null {
  if (!sameTree(root, memo)) return null;
  // List memo of every group (the tree is unchanged, so `parent` locates a fixture's list).
  const byGroup = new Map<FixtureGroup, ListMemo>();
  const collect = (m: ListMemo) => {
    for (const [i, child] of m.groups) {
      byGroup.set(m.src[i] as FixtureGroup, child);
      collect(child);
    }
  };
  collect(memo);
  // Changed fixtures per list.
  const perList = new Map<ListMemo, Fixture[]>();
  for (const f of changes) {
    const m = f.parent ? byGroup.get(toRaw(f.parent)) : memo;
    if (!m) continue; // not in the tree (deleted, or its group is not)
    const list = perList.get(m);
    if (list) list.push(f);
    else perList.set(m, [f]);
  }
  /** Applies the changes below `m` (depth first); returns its (possibly new) doc nodes. */
  const apply = (m: ListMemo): DocNode[] | null => {
    let out = m.out;
    const set = (i: number, node: DocNode) => {
      if (out === m.out) out = m.out.slice();
      out[i] = node;
    };
    for (const [i, child] of m.groups) {
      const before = child.out;
      const children = apply(child);
      if (!children) return null;
      const group = m.src[i] as FixtureGroup;
      const doc = m.out[i] as DocGroup;
      if (children !== before || !sameGroupFields(doc, group)) set(i, docGroupOf(group, children));
    }
    const fixtures = perList.get(m);
    if (fixtures) {
      let positions: Map<SceneNode, number> | null = null;
      if (fixtures.length > SCAN_LIMIT) {
        positions = new Map();
        for (let i = 0; i < m.src.length; i++) positions.set(m.src[i]!, i);
      }
      for (const f of fixtures) {
        const i = positions ? (positions.get(f) ?? -1) : m.src.indexOf(f);
        // Not where `parent` says: let the caller capture in full.
        if (i < 0) return null;
        const fragment = cache.fragment(f);
        if (fragment !== out[i]) set(i, fragment);
      }
    }
    m.out = out;
    return out;
  };
  return apply(memo);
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
    const root = toRaw(parts.sceneNodes);
    const changes = this.cache.takeChanges();
    // Same tree as the last capture: patch its nodes with the changed
    // fragments only (pointer compares over the tree, no per-fixture lookup).
    const patched = changes && this.memo ? patchCapture(root, this.memo, changes, this.cache) : null;
    if (patched) {
      this.captureStats.patched++;
      return { head, nodes: patched };
    }
    this.captureStats.full++;
    this.memo = fullCapture(root, this.cache);
    return { head, nodes: this.memo.out };
  }

  /** How often `capture` patched the previous doc / walked the whole tree (tests, diagnostics). */
  readonly captureStats = { patched: 0, full: 0 };

  /** Tree of the last capture (list identities and the doc nodes built from them). */
  private memo: ListMemo | null = null;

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

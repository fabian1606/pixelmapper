import { toRaw } from 'vue';
import type { Fixture } from '~/utils/engine/core/fixture';
import { fixtureJson, makeFragment, type FixtureFragment } from './fixture-fragment';

/**
 * Per-fixture fragment cache of the live project (save path at 1M channels).
 *
 * The store reports which fixtures may have changed (`note(fixtures)`: the
 * sync hints of history commands, `flushEngineOutput` / `markChannelsDirty`,
 * model writes of the engine sync; `note()` without fixtures = unknown =
 * every fixture). A capture re-serializes only fixtures noted since their
 * fragment was built; everything else reuses its fragment, so a capture
 * costs the edit plus one cheap walk over the tree.
 *
 * Safety nets:
 * - an unknown change invalidates everything (epoch bump, O(1)); revalidation
 *   rebuilds the text and keeps the old fragment (and hash) when equal;
 * - `prewarm` rebuilds stale fragments in time slices before a capture, so
 *   a full revalidation never blocks the main thread in one piece;
 * - `scrub` re-verifies a rotating window of fixtures on every capture: a
 *   mutation path that forgot its hint is still persisted, only later.
 */

// ── Types ────────────────────────────────────────────────────────────────────

interface Entry {
  fragment: FixtureFragment;
  /** Epoch the fragment was verified in. */
  epoch: number;
}

/** Statistics of the cache (tests, diagnostics). */
export interface FragmentCacheStats {
  /** Fragments (re)built since creation. */
  built: number;
  /** Rebuilds whose text differed although no hint named the fixture (scrub hits). */
  scrubHits: number;
}

// ── Cache ────────────────────────────────────────────────────────────────────

export class FragmentCache {
  private entries = new WeakMap<Fixture, Entry>();
  private dirty = new Set<Fixture>();
  /** Bumped by an unknown change: every entry of an older epoch is stale. */
  private epoch = 1;
  /** Position of the rotating scrub window. */
  private scrubAt = 0;
  /** Resume point of `prewarm` in `prewarmList` (valid for `prewarmEpoch`). */
  private prewarmAt = 0;
  private prewarmList: readonly Fixture[] | null = null;
  private prewarmEpoch = 0;
  /**
   * Fixtures whose fragment may differ from the one the last `takeChanges`
   * caller saw (noted, rebuilt to a new fragment, scrub hits, seeds); null =
   * unknown (every fixture). Lets `LiveDoc.capture` patch its previous doc
   * instead of looking up every fixture's fragment.
   */
  private changes: Set<Fixture> | null = null;
  readonly stats: FragmentCacheStats = { built: 0, scrubHits: 0 };

  /** Notes changed fixtures; no argument / null = unknown (all stale). */
  note(fixtures?: Iterable<Fixture> | null): void {
    if (!fixtures) {
      this.epoch++;
      this.dirty.clear();
      this.changes = null;
      return;
    }
    const changes = this.changes;
    for (const f of fixtures) {
      const raw = toRaw(f);
      this.dirty.add(raw);
      changes?.add(raw);
    }
  }

  /**
   * Fixtures whose fragment may have changed since the previous call (null =
   * unknown: every fixture); starts a new change set. The first call after
   * creation / `clear` returns null.
   */
  takeChanges(): Set<Fixture> | null {
    const out = this.changes;
    this.changes = new Set();
    return out;
  }

  /** Forget everything (project switch). */
  clear(): void {
    this.entries = new WeakMap();
    this.dirty.clear();
    this.epoch++;
    this.changes = null;
  }

  /**
   * Records `fragment` as the current serialization of `fixture` (the
   * fixture was just deserialized from it, or its text was verified).
   */
  seed(fixture: Fixture, fragment: FixtureFragment): void {
    const f = toRaw(fixture);
    const previous = this.entries.get(f);
    if (previous?.fragment !== fragment) this.changes?.add(f);
    this.entries.set(f, { fragment, epoch: this.epoch });
    this.dirty.delete(f);
  }

  /** The fragment of `fixture` when it is known to be current, else null. */
  current(fixture: Fixture): FixtureFragment | null {
    const f = toRaw(fixture);
    const entry = this.entries.get(f);
    return entry && entry.epoch === this.epoch && !this.dirty.has(f) ? entry.fragment : null;
  }

  /** True when `fixture` needs a rebuild before its fragment can be used. */
  isStale(fixture: Fixture): boolean {
    return this.current(fixture) === null;
  }

  /** Current fragment of `fixture` (rebuilt when stale). */
  fragment(fixture: Fixture): FixtureFragment {
    const f = toRaw(fixture);
    const entry = this.entries.get(f);
    if (entry && entry.epoch === this.epoch && !this.dirty.has(f)) return entry.fragment;
    return this.rebuild(f, entry);
  }

  /** Re-serializes `f`; keeps the previous fragment object when the text is equal. */
  private rebuild(f: Fixture, entry: Entry | undefined): FixtureFragment {
    const json = fixtureJson(f);
    this.stats.built++;
    const fragment = entry && entry.fragment.json === json && entry.fragment.id === f.id
      ? entry.fragment
      : makeFragment(f.id, json);
    if (fragment !== entry?.fragment) this.changes?.add(f);
    this.entries.set(f, { fragment, epoch: this.epoch });
    this.dirty.delete(f);
    return fragment;
  }

  /**
   * Rebuilds stale fragments of `fixtures` until `deadline` (a
   * `performance.now()` value). Returns true when none is stale any more.
   * Call it in slices before a capture so the capture itself stays small.
   */
  prewarm(fixtures: readonly Fixture[], deadline: number): boolean {
    // Hinted fixtures first (usually the whole work).
    for (const f of this.dirty) {
      if (performance.now() >= deadline) return false;
      this.fragment(f);
    }
    // Then the whole list (new fixtures, or everything after an unknown
    // change), resuming where the previous slice stopped: a fixture before
    // the resume point that changes again is noted (`dirty`) or bumps the epoch.
    if (fixtures !== this.prewarmList || this.prewarmEpoch !== this.epoch) {
      this.prewarmList = fixtures;
      this.prewarmEpoch = this.epoch;
      this.prewarmAt = 0;
    }
    for (let i = this.prewarmAt; i < fixtures.length; i++) {
      const f = toRaw(fixtures[i]!);
      const entry = this.entries.get(f);
      if (entry && entry.epoch === this.epoch && !this.dirty.has(f)) continue;
      // Check the clock every fixture that needed work (a strip is ~1 ms).
      if (performance.now() >= deadline) {
        this.prewarmAt = i;
        return false;
      }
      this.rebuild(f, entry);
    }
    this.prewarmAt = fixtures.length;
    return true;
  }

  /**
   * Re-verifies fixtures of `fixtures` (rotating window) until `deadline`
   * (at least one, at most the whole list): a fixture changed without a hint
   * gets its new fragment. Returns how many fragments changed this way.
   */
  scrub(fixtures: readonly Fixture[], deadline: number): number {
    const n = fixtures.length;
    if (n === 0) return 0;
    let hits = 0;
    for (let k = 0; k < n; k++) {
      if (k > 0 && performance.now() >= deadline) break;
      if (this.scrubAt >= n) this.scrubAt = 0;
      const f = toRaw(fixtures[this.scrubAt++]!);
      const entry = this.entries.get(f);
      // Stale ones are rebuilt by the capture anyway.
      if (!entry || entry.epoch !== this.epoch || this.dirty.has(f)) continue;
      const json = fixtureJson(f);
      if (json !== entry.fragment.json) {
        hits++;
        this.stats.scrubHits++;
        this.changes?.add(f);
        this.entries.set(f, { fragment: makeFragment(f.id, json), epoch: this.epoch });
      }
    }
    return hits;
  }
}

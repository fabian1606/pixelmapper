/**
 * Feed of fixture model changes of the engine store, for derived state that
 * should be updated in proportion to an edit instead of rebuilt over every
 * fixture (canvas scene records, the view-switch height range, ...).
 *
 * The store notes exactly what its save path notes (`LiveDoc.note`): the
 * sync hints of `flushEngineOutput` / `markChannelsDirty` / drags, the model
 * writes of the engine sync and the touched fixtures of every applied
 * history command; `note()` without fixtures means "unknown" (any fixture
 * may have changed). Every subscriber gets its own pending set and takes it
 * when it recomputes; a pending set that grows past `MAX_PENDING` becomes
 * "unknown" (the subscriber recomputes in full, as it would have before).
 *
 * The feed says nothing about the fixture list itself (added, removed,
 * reordered fixtures): subscribers compare the list (or its index version)
 * on their own and rebuild when it changed.
 */
import { toRaw } from 'vue';
import type { Fixture } from '~/utils/engine/core/fixture';

/** Pending changes above which a subscriber is told "unknown" instead. */
const MAX_PENDING = 65_536;

/** One subscriber's view of the feed. */
export interface ChangeCursor {
  /**
   * Fixtures noted since the previous call (null = unknown: every fixture
   * may have changed, recompute in full). The first call returns null.
   */
  take(): Set<Fixture> | null;
  /** Stops receiving notes. */
  close(): void;
}

/** Pending state of a subscriber (null = unknown). */
interface Sub {
  pending: Set<Fixture> | null;
}

/** See the file header. */
export class ChangeFeed {
  private subs = new Set<Sub>();

  /** Notes changed fixtures; omitted / null = unknown. */
  note(fixtures?: Iterable<Fixture> | null): void {
    if (this.subs.size === 0) return;
    if (!fixtures) {
      for (const sub of this.subs) sub.pending = null;
      return;
    }
    for (const sub of this.subs) {
      const pending = sub.pending;
      if (!pending) continue;
      for (const f of fixtures) pending.add(toRaw(f));
      if (pending.size > MAX_PENDING) sub.pending = null;
    }
  }

  /** A new subscriber (its first `take` is "unknown"). */
  subscribe(): ChangeCursor {
    const sub: Sub = { pending: null };
    this.subs.add(sub);
    return {
      take: () => {
        const out = sub.pending;
        sub.pending = new Set();
        return out;
      },
      close: () => { this.subs.delete(sub); },
    };
  }
}

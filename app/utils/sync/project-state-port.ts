import type { SnapshotDoc } from '~/utils/sync/snapshot-doc/snapshot-doc';

/**
 * Port between the sync engine and the live project state (ADR 0004 §3.2).
 *
 * The sync engine never models project state itself: it computes base,
 * rebased and working states by applying snapshots and replaying changes
 * through the same code paths that load a project (snapshot apply + command /
 * live-op replay registry). The engine-store implements this port; tests use
 * a small fake.
 */

/** A change to replay (server row, outbox row or rebased payload). */
export interface ReplayableChange {
  /** `commandType` or live-op type. */
  type: string;
  payload: unknown;
  /** Author (live-op handlers may use it); empty for local changes. */
  userId?: string;
}

export interface ProjectStatePort {
  /**
   * Immutable doc of the live state. Cheap: unchanged fixtures share their
   * fragments with earlier captures (never mutate a doc).
   */
  capture(): SnapshotDoc;
  /**
   * Replace the live state with `doc` (may throw `IncompatibleProjectError`).
   * Live fixtures whose serialization equals the doc's may be kept.
   */
  apply(doc: SnapshotDoc): void;
  /**
   * Optional: parse `doc`'s fixtures ahead of `apply(doc)` in short slices
   * (project open at 1M channels), so the synchronous apply stays short.
   */
  prepare?(doc: SnapshotDoc): Promise<void>;
  /**
   * Optional: bring the live state's cached serialization up to date in
   * short slices, so the next `capture()` only re-serializes what changed
   * after it resolved (a capture after an unknown change would otherwise
   * rebuild every fixture in one task: seconds at 1M channels).
   */
  prewarm?(): Promise<void>;
  /**
   * Apply one change to the live state without persisting or broadcasting
   * it. Returns false when no handler exists for the type.
   */
  replay(change: ReplayableChange): boolean;
}

import { deepClone, rebaseChange } from '~/utils/sync/merge';
import { lazySnapshotView, type ParseMemo, type SnapshotDoc } from '~/utils/sync/snapshot-doc/snapshot-doc';
import type { ProjectStatePort, ReplayableChange } from '~/utils/sync/project-state-port';
import type { SyncConflictItem } from '~/utils/sync/sync-conflicts';

/**
 * Rebase computation (ADR 0004 §3.2 step 4).
 *
 * Runs synchronously on the live state through the `ProjectStatePort`, so no
 * user edit can interleave. On return the live state equals
 * `new base + rebased pending changes`.
 *
 * Cost at scale: states are `SnapshotDoc`s, so a capture after a replay costs
 * the fixtures the change touched (plus a tree walk) and an apply keeps the
 * live fixtures whose serialization equals the target's. Adapters read
 * `ProjectSnapshot` views whose scene is parsed on first access, each
 * fragment at most once per rebase (shared between the views, read-only).
 */

// ── Types ────────────────────────────────────────────────────────────────────

/** A pending local change (outbox row or a row not yet written). */
export interface PendingRow {
  id: string;
  type: string;
  kind: 'command' | 'live-op';
  payload: unknown;
  dedupKey?: string;
}

export interface RebaseInput {
  port: ProjectStatePort;
  /** Old base snapshot (server state the pending changes were made on). */
  base: SnapshotDoc;
  /** Server changes to apply to the old base, in server order. */
  remote: ReplayableChange[];
  /** Pending local changes, in outbox order. */
  pending: PendingRow[];
}

export interface RebaseOutput {
  /** Old base + remote changes (the server state now). */
  newBase: SnapshotDoc;
  /** Kept pending changes with rebased payloads (outbox order). */
  rebased: PendingRow[];
  /** Pending changes the adapters dropped (target gone, no-op). */
  skipped: PendingRow[];
  /** True conflicts (local won), with the change type. */
  conflicts: SyncConflictItem[];
  /** Live state after the rebase (new base + rebased changes). */
  working: SnapshotDoc;
}

// ── Rebase ───────────────────────────────────────────────────────────────────

/** Replay a change, logging (not throwing) when it fails. */
function safeReplay(port: ProjectStatePort, change: ReplayableChange): void {
  try {
    if (!port.replay(change)) console.warn(`[sync] no handler for change "${change.type}"`);
  }
  catch (err) {
    console.warn(`[sync] replay of "${change.type}" failed:`, err);
  }
}

/**
 * Compute new base, rebased pending changes and the working state.
 *
 * 1. `previous[i]` = old base + original pending[0..i-1] (what change i was
 *    originally applied to; lets adapters tell remote edits from local ones).
 * 2. new base = old base + remote changes.
 * 3. Each pending change is rebased against new base + already rebased
 *    changes, then replayed. Skipped changes are dropped.
 */
export function computeRebase(input: RebaseInput): RebaseOutput {
  const { port, base, remote, pending } = input;
  // Parsed fragments shared by every adapter view of this rebase.
  const memo: ParseMemo = new WeakMap();

  // 1. States the pending changes were originally applied to.
  port.apply(base);
  const previous: SnapshotDoc[] = [];
  for (const row of pending) {
    previous.push(port.capture());
    safeReplay(port, { type: row.type, payload: row.payload });
  }

  // 2. Server state now.
  port.apply(base);
  for (const change of remote) safeReplay(port, change);
  const newBase = port.capture();

  // 3. Transform and replay the pending changes in order.
  const rebased: PendingRow[] = [];
  const skipped: PendingRow[] = [];
  const conflicts: SyncConflictItem[] = [];
  let current = newBase;
  pending.forEach((row, i) => {
    const result = rebaseChange(
      { type: row.type, payload: row.payload, kind: row.kind },
      lazySnapshotView(current, memo),
      lazySnapshotView(previous[i]!, memo),
    );
    for (const conflict of result.conflicts) conflicts.push({ changeType: row.type, conflict });
    if (result.skipped) {
      skipped.push(row);
      return;
    }
    // A fresh copy: adapters may return values of the (shared, read-only)
    // state views, which must never reach the live state.
    const next = { ...row, payload: deepClone(result.payload) };
    safeReplay(port, { type: next.type, payload: next.payload });
    rebased.push(next);
    current = port.capture();
  });

  return { newBase, rebased, skipped, conflicts, working: current };
}

/** Apply a list of changes to `doc` through the port; returns the result. */
export function applyChanges(port: ProjectStatePort, doc: SnapshotDoc, changes: ReplayableChange[]): SnapshotDoc {
  port.apply(doc);
  for (const change of changes) safeReplay(port, change);
  return port.capture();
}

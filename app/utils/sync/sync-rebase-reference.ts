import type { ProjectSnapshot } from '~/utils/engine/serialize';
import { rebaseChange } from '~/utils/sync/merge';
import type { ReplayableChange } from '~/utils/sync/project-state-port';
import type { PendingRow } from '~/utils/sync/sync-rebase';
import type { SyncConflictItem } from '~/utils/sync/sync-conflicts';

/**
 * Test reference: the rebase as it was before snapshot docs (commit
 * 8217fcd~1, `sync-rebase.ts`), on plain `ProjectSnapshot`s. The only
 * change is the dropped `migratePendingPayload` step (identity for current
 * payloads; its migration module no longer exists). Used by
 * `sync-rebase-equivalence.test.ts` to prove the doc-based rebase computes
 * the same results. Never imported by app code.
 */

// ── Types ────────────────────────────────────────────────────────────────────

/** The former `ProjectStatePort`: captures and applies plain snapshots. */
export interface PlainStatePort {
  /** JSON copy of the live state (never aliases live objects). */
  capture(): ProjectSnapshot;
  /** Replace the live state with `snapshot`. */
  apply(snapshot: ProjectSnapshot): void;
  /** Apply one change to the live state; false when no handler exists. */
  replay(change: ReplayableChange): boolean;
}

/** Input of the reference rebase. */
export interface PlainRebaseInput {
  port: PlainStatePort;
  base: ProjectSnapshot;
  remote: ReplayableChange[];
  pending: PendingRow[];
}

/** Output of the reference rebase (states as plain snapshots). */
export interface PlainRebaseOutput {
  newBase: ProjectSnapshot;
  rebased: PendingRow[];
  skipped: PendingRow[];
  conflicts: SyncConflictItem[];
  working: ProjectSnapshot;
}

// ── Rebase ───────────────────────────────────────────────────────────────────

/** Replay a change, logging (not throwing) when it fails (as the former code). */
function safeReplay(port: PlainStatePort, change: ReplayableChange): void {
  try {
    if (!port.replay(change)) console.warn(`[sync] no handler for change "${change.type}"`);
  }
  catch (err) {
    console.warn(`[sync] replay of "${change.type}" failed:`, err);
  }
}

/** The former `computeRebase` (see the file header). */
export function computeRebasePlain(input: PlainRebaseInput): PlainRebaseOutput {
  const { port, base, remote, pending } = input;

  // 1. States the pending changes were originally applied to.
  port.apply(base);
  const previous: ProjectSnapshot[] = [];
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
    const result = rebaseChange({ type: row.type, payload: row.payload, kind: row.kind }, current, previous[i]);
    for (const conflict of result.conflicts) conflicts.push({ changeType: row.type, conflict });
    if (result.skipped) {
      skipped.push(row);
      return;
    }
    const next = { ...row, payload: result.payload };
    safeReplay(port, { type: next.type, payload: next.payload });
    rebased.push(next);
    current = port.capture();
  });

  return { newBase, rebased, skipped, conflicts, working: current };
}

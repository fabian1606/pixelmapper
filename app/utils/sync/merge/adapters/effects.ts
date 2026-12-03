import type { Effect } from '~/utils/effects/types';
import { mergeEntityLists } from '../merge-entity-lists';
import { deepClone, deepEqual } from '../values';
import { registerRebaseAdapter, type RebaseAdapter, type RebaseState } from './registry';
import { ok, skip } from './helpers';

/**
 * Rebase adapter for the effect list (`ProjectSnapshot.effects`,
 * effect-editor plan §4.1 "Persistence and sync").
 *
 * `SetEffect` carries full before/after snapshots of ONE effect. The rebase
 * turns them into a 3-way merge of that effect keyed by id (same rules as
 * the former modifier list, `merge-entity-lists.ts`): fields edited remotely
 * survive a local edit of other fields, nested motion segments and textures
 * merge by id, true conflicts let local win.
 */

// ── Payload ──────────────────────────────────────────────────────────────────

/** `SetEffect` history command (see `set-effect-command.ts`). */
interface SetEffectPayload {
  effectId: string;
  before: Effect | null;
  after: Effect | null;
  description?: string;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Effect list of a state. Defensive: snapshots written before effects
 * existed have no `effects` field.
 */
export function effectsOf(state: RebaseState | undefined): Effect[] {
  const list = (state as { effects?: unknown } | undefined)?.effects;
  return Array.isArray(list) ? (list as Effect[]) : [];
}

/** A nullable snapshot as a 0/1-element list for `mergeEntityLists`. */
const asList = (e: Effect | null | undefined): Effect[] => (e ? [e] : []);

/** Id of the payload's effect (falls back to the snapshots' ids). */
function payloadId(p: SetEffectPayload): string {
  return String(p.effectId ?? p.after?.id ?? p.before?.id ?? '');
}

// ── Adapter ──────────────────────────────────────────────────────────────────

/**
 * `SetEffect`: base = before, local = after, remote = the effect in the
 * current state (all by id).
 * - create (`before = null`): kept; if the id exists remotely, field merge;
 * - edit: field merge; deleted remotely → re-created with a `remove-modify`
 *   conflict (local wins, like modifiers);
 * - delete (`after = null`): removed unless modified remotely, then kept with
 *   a `remove-modify` conflict;
 * - nothing left to change (e.g. deleted on both sides) → skipped.
 * Rebased payload: `{ before: current, after: merged }` so undo restores the
 * state the change is now applied to.
 */
export const setEffectAdapter: RebaseAdapter = (payload: SetEffectPayload, { current }) => {
  const id = payloadId(payload);
  if (!id) return skip(payload, 'effect payload without id');
  const remote = effectsOf(current).find(e => e.id === id) ?? null;
  const { value, conflicts } = mergeEntityLists(asList(payload.before), asList(payload.after), asList(remote));
  const merged = value.find(e => e.id === id) ?? null;
  // Already the current state (e.g. delete of an effect deleted remotely).
  if (deepEqual(merged, remote)) return skip(payload, `effect ${id} already matches`, conflicts);
  return ok({ ...payload, effectId: id, before: remote ? deepClone(remote) : null, after: merged }, conflicts);
};

// ── Registration ─────────────────────────────────────────────────────────────

/** Register all effect adapters. */
export function registerEffectAdapters(): void {
  registerRebaseAdapter('SetEffect', setEffectAdapter);
}

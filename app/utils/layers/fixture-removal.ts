/**
 * Deleted fixtures and the active layer assignments (preset-layers plan
 * §7): deleting fixtures takes them out of every assignment, undo puts them
 * back. Pure; called from the delete command, never from a watcher.
 */
import type { LayerAssignment, LayerFixtureId } from './types';
import { idKey } from './category-channels';

/** Fixtures one assignment lost, in their old order. */
export interface RemovedFromAssignment {
  presetId: string;
  fixtureIds: LayerFixtureId[];
}

/** Result of `dropFixturesFromAssignments`. */
export interface DroppedFixtures {
  /** The assignments without the fixtures (empty assignments dropped). */
  next: LayerAssignment[];
  /** What each assignment lost (for undo). */
  removed: RemovedFromAssignment[];
}

/**
 * The assignments without the fixtures `gone` (string keys). Null when no
 * assignment holds any of them, so callers write nothing then.
 */
export function dropFixturesFromAssignments(
  assignments: readonly LayerAssignment[],
  gone: ReadonlySet<string>,
): DroppedFixtures | null {
  if (assignments.length === 0 || gone.size === 0) return null;
  const next: LayerAssignment[] = [];
  const removed: RemovedFromAssignment[] = [];
  for (const a of assignments) {
    const lost = a.fixtureIds.filter(id => gone.has(idKey(id)));
    if (lost.length === 0) {
      next.push(a);
      continue;
    }
    removed.push({ presetId: a.presetId, fixtureIds: lost });
    const rest = a.fixtureIds.filter(id => !gone.has(idKey(id)));
    if (rest.length > 0) next.push({ presetId: a.presetId, fixtureIds: rest });
  }
  return removed.length > 0 ? { next, removed } : null;
}

/**
 * Puts removed fixtures back: into the assignment of the same layer when
 * there is one (appended, without duplicates), else as a new assignment at
 * the end.
 */
export function restoreFixturesToAssignments(
  assignments: readonly LayerAssignment[],
  removed: readonly RemovedFromAssignment[],
): LayerAssignment[] {
  const next = assignments.map(a => ({ presetId: a.presetId, fixtureIds: [...a.fixtureIds] }));
  for (const r of removed) {
    const own = next.find(a => a.presetId === r.presetId);
    if (!own) {
      next.push({ presetId: r.presetId, fixtureIds: [...r.fixtureIds] });
      continue;
    }
    const has = new Set(own.fixtureIds.map(idKey));
    for (const id of r.fixtureIds) if (!has.has(idKey(id))) own.fixtureIds.push(id);
  }
  return next;
}

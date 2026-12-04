import { FixtureGroup } from '~/utils/engine/core/group';
import type { SceneNode } from '~/utils/engine/core/group';
import type { LiveMapping } from './types';

/**
 * Pure helpers for the live `select` action (preset-layers plan L11).
 *
 * A select target uses the target model of the group dimmer: `groupId`
 * (every fixture below the group, links included) or `fixtureId`. The
 * selection itself is the canvas selection (`engineStore.selectedIds`),
 * which may also hold group ids (a group picked in the scene tree covers
 * its fixtures). These helpers work on fixture ids only and expand such
 * group ids first, so "is the target selected" and "remove the target"
 * agree with what the canvas shows.
 */

/** Fixture or group id as stored in the scene. */
export type SceneId = string | number;

/** Key of a target: `group:<id>` / `fixture:<id>` (same as the dimmer-group key), null without a target. */
export function selectTargetKey(m: LiveMapping): string | null {
  if (m.groupId != null && m.groupId !== '') return `group:${m.groupId}`;
  if (m.fixtureId != null && m.fixtureId !== '') return `fixture:${m.fixtureId}`;
  return null;
}

/**
 * Fixture ids per target key for every group and fixture of the scene.
 * Built once per scene change, so a lit check is a map lookup. Fixture ids
 * are stored with their scene type; keys use `String(id)` like the editor.
 */
export function buildTargetIndex(nodes: readonly SceneNode[]): Map<string, SceneId[]> {
  const index = new Map<string, SceneId[]>();
  const visit = (list: readonly SceneNode[]) => {
    for (const node of list) {
      if (node instanceof FixtureGroup) {
        index.set(`group:${node.id}`, node.getAllFixtures().map(f => f.id));
        visit(node.children);
      } else {
        index.set(`fixture:${node.id}`, [node.id]);
      }
    }
  };
  visit(nodes);
  return index;
}

/**
 * Fixture ids the selection covers: selected fixture ids plus every fixture
 * of a selected group. Ids are kept as `String(id)` so number / string ids
 * from different sources match.
 */
export function coveredFixtureKeys(selected: ReadonlySet<SceneId>, index: ReadonlyMap<string, SceneId[]>): Set<string> {
  const out = new Set<string>();
  for (const id of selected) {
    const groupFixtures = index.get(`group:${id}`);
    if (groupFixtures) for (const f of groupFixtures) out.add(String(f));
    else out.add(String(id));
  }
  return out;
}

/** Whether every fixture of a target is covered (an empty target is never selected). */
export function isTargetCovered(ids: readonly SceneId[] | undefined, covered: ReadonlySet<string>): boolean {
  if (!ids?.length) return false;
  for (const id of ids) if (!covered.has(String(id))) return false;
  return true;
}

/**
 * The selection with the target's fixtures added (`on`) or removed. Group
 * ids in the selection are expanded into their fixtures before removing,
 * so taking one fixture out of a selected group leaves the rest selected.
 * Returns the same set when nothing changes (no reactive write needed).
 */
export function withTarget(
  selected: ReadonlySet<SceneId>,
  targetIds: readonly SceneId[],
  on: boolean,
  index: ReadonlyMap<string, SceneId[]>,
): ReadonlySet<SceneId> {
  if (targetIds.length === 0) return selected;
  if (on) {
    const covered = coveredFixtureKeys(selected, index);
    if (isTargetCovered(targetIds, covered)) return selected;
    const next = new Set(selected);
    for (const id of targetIds) if (!covered.has(String(id))) next.add(id);
    return next;
  }
  const gone = new Set(targetIds.map(String));
  // Only a selection that touches the target changes.
  const covered = coveredFixtureKeys(selected, index);
  if (![...gone].some(k => covered.has(k))) return selected;
  const next = new Set<SceneId>();
  for (const id of selected) {
    const groupFixtures = index.get(`group:${id}`);
    if (groupFixtures) {
      // A selected group that overlaps the target falls apart into its remaining fixtures.
      if (groupFixtures.some(f => gone.has(String(f)))) {
        for (const f of groupFixtures) if (!gone.has(String(f))) next.add(f);
      } else next.add(id);
    } else if (!gone.has(String(id))) next.add(id);
  }
  return next;
}

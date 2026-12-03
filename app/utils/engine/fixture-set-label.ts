/**
 * Human-readable description of a fixture set — shared by everything that
 * names "which fixtures": preset rows (`preset-diff.ts`) and the effect
 * timeline's groups ("Motion · Front Truss", "Motion · Robe Pixel 8",
 * "Motion · 3 of 5").
 *
 * `describeFixtureSet` only classifies the set against the sidebar groups
 * (pure, no wording); each caller formats the result for its place:
 * - `group`: exactly the fixtures of one sidebar group (nested groups and
 *   linked fixtures count as members, `FixtureGroup.getAllFixtures`);
 * - `groups`: exactly the union of several disjoint groups;
 * - `group-plus`: one whole group plus other fixtures;
 * - `fixture`: a single fixture;
 * - `mixed`: anything else.
 * The largest groups win: a group nested in a whole selected group is not
 * named separately.
 */
import { FixtureGroup } from './core/group';
import type { SceneNode } from './core/group';

type FixtureId = string | number;

/** Classification of a fixture set (see file header). */
export type FixtureSetDescription =
  | { kind: 'group'; name: string }
  | { kind: 'groups'; names: string[] }
  | { kind: 'group-plus'; name: string; extra: number }
  | { kind: 'fixture'; name: string }
  | { kind: 'mixed'; count: number; firstName: string };

/** Every group of the scene tree, depth-first in sidebar order. */
function allGroups(nodes: readonly SceneNode[]): FixtureGroup[] {
  const out: FixtureGroup[] = [];
  const walk = (list: readonly SceneNode[]) => {
    for (const node of list) {
      if (!(node instanceof FixtureGroup)) continue;
      out.push(node);
      walk(node.children);
    }
  };
  walk(nodes);
  return out;
}

/**
 * Classifies `fixtureIds` against the sidebar groups of `nodes`.
 * `nameOf` gives a fixture's display name (missing → "Fixture").
 */
export function describeFixtureSet(
  fixtureIds: readonly FixtureId[],
  nameOf: (id: FixtureId) => string | undefined,
  nodes: readonly SceneNode[] = [],
): FixtureSetDescription {
  const ids = [...new Set(fixtureIds)];
  const set = new Set(ids.map(String));
  const firstName = (ids.length > 0 ? nameOf(ids[0]!) : undefined) ?? 'Fixture';

  // Groups whose every member is in the set, largest first.
  const contained = allGroups(nodes)
    .map(g => ({ g, members: new Set(g.getAllFixtures().map(f => String(f.id))) }))
    .filter(c => c.members.size > 0 && [...c.members].every(id => set.has(id)))
    .sort((a, b) => b.members.size - a.members.size);

  // Greedy cover by disjoint whole groups (a nested group inside a chosen one is skipped).
  const chosen: typeof contained = [];
  const covered = new Set<string>();
  for (const c of contained) {
    if ([...c.members].some(id => covered.has(id))) continue;
    chosen.push(c);
    for (const id of c.members) covered.add(id);
  }

  if (chosen.length > 0 && covered.size === set.size) {
    return chosen.length === 1 ? { kind: 'group', name: chosen[0]!.g.name } : { kind: 'groups', names: chosen.map(c => c.g.name) };
  }
  if (chosen.length === 1) return { kind: 'group-plus', name: chosen[0]!.g.name, extra: set.size - covered.size };
  if (ids.length === 1) return { kind: 'fixture', name: firstName };
  return { kind: 'mixed', count: ids.length, firstName };
}

// ── Formatting ───────────────────────────────────────────────────────────────

/** Preset row label: "Front (Group)", "Front (Group) + 2 more", "Spot 1", "Spot 1 + 3 more". */
export function formatPresetSetLabel(d: FixtureSetDescription): string {
  switch (d.kind) {
    case 'group': return `${d.name} (Group)`;
    case 'groups': return d.names.map(n => `${n} (Group)`).join(' + ');
    case 'group-plus': return `${d.name} (Group) + ${d.extra} more`;
    case 'fixture': return d.name;
    case 'mixed': return `${d.firstName} + ${d.count - 1} more`;
  }
}

/**
 * Label of an effect's fixtures among a selection (timeline groups, assign
 * cursor): null when the effect has exactly the selected fixtures, else the
 * `formatEffectSetLabel` text.
 */
export function effectMembersLabel(
  memberIds: readonly FixtureId[],
  selected: ReadonlySet<FixtureId>,
  nameOf: (id: FixtureId) => string | undefined,
  nodes: readonly SceneNode[] = [],
): string | null {
  if (memberIds.length === selected.size && memberIds.every(id => selected.has(id))) return null;
  const d = describeFixtureSet(memberIds, nameOf, nodes);
  return formatEffectSetLabel(d, memberIds.filter(id => selected.has(id)).length, selected.size);
}

/**
 * Timeline group label: a group's / groups' / fixture's name; a mixed set
 * (incl. a group plus single fixtures) as "3 of 5" — its members among the
 * `selectedCount` selected fixtures.
 */
export function formatEffectSetLabel(d: FixtureSetDescription, membersSelected: number, selectedCount: number): string {
  switch (d.kind) {
    case 'group': return d.name;
    case 'groups': return d.names.join(' + ');
    case 'fixture': return d.name;
    case 'group-plus':
    case 'mixed': return `${membersSelected} of ${selectedCount}`;
  }
}

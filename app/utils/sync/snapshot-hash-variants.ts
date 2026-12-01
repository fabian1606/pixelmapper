import type { Fixture } from '~/utils/engine/core/fixture';
import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';
import type { ProjectState, Rng } from '~/utils/engine/random-project';
import { collectFixtures } from '~/utils/engine/scene-tree';

/**
 * Test helpers of `snapshot-hash-equivalence.test.ts`: variants of a
 * random project state (`randomProjectState`) that keep or change its
 * persisted content. Every mutator edits the live objects in place and
 * returns the fixtures whose serialization it changed (the hint a store
 * would give the save path), or `false` when the state has nothing to edit.
 * Never imported by app code.
 */

// ── Types ────────────────────────────────────────────────────────────────────

/** Edits `state` in place; touched fixtures, or false when not applicable. */
export type StateMutator = (state: ProjectState, rng: Rng) => Fixture[] | false;

/** A named variant and whether it changes the hashed content. */
export interface StateVariant {
  name: string;
  /** True when the content (hash input) changes; false = same content. */
  changesContent: boolean;
  mutate: StateMutator;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Groups of a live tree (pre-order). */
function groupsOf(nodes: readonly SceneNode[], out: FixtureGroup[] = []): FixtureGroup[] {
  for (const n of nodes) {
    if (!(n instanceof FixtureGroup)) continue;
    out.push(n);
    groupsOf(n.children, out);
  }
  return out;
}

/** Random element of a non-empty list. */
const pickOf = <T>(rng: Rng, list: readonly T[]): T => list[Math.floor(rng.next() * list.length)]!;

/**
 * Copy of plain JSON data with every object's keys re-inserted in a random
 * order (same content, different `JSON.stringify` text).
 */
export function shuffleKeys<T>(value: T, rng: Rng): T {
  if (Array.isArray(value)) return value.map(v => shuffleKeys(v, rng)) as T;
  if (!value || typeof value !== 'object') return value;
  const entries = Object.entries(value as Record<string, unknown>);
  for (let i = entries.length - 1; i > 0; i--) {
    const j = Math.floor(rng.next() * (i + 1));
    [entries[i], entries[j]] = [entries[j]!, entries[i]!];
  }
  return Object.fromEntries(entries.map(([k, v]) => [k, shuffleKeys(v, rng)])) as T;
}

// ── Same content ─────────────────────────────────────────────────────────────

/**
 * Shuffles the key insertion order of the plain data inside the state:
 * chaser configs, kind configs, fixture / project extension data, effects,
 * presets, live pages, positions, bases, section members.
 */
const shuffleNested: StateMutator = (s, rng) => {
  const fixtures = collectFixtures(s.sceneNodes);
  for (const f of fixtures) {
    for (const ch of f.channels) ch.chaserConfig = shuffleKeys(ch.chaserConfig, rng);
    if (f.kind) f.kind = shuffleKeys(f.kind, rng);
    if (f.extensionData) f.extensionData = shuffleKeys(f.extensionData, rng);
    f.fixturePosition = shuffleKeys(f.fixturePosition, rng);
  }
  if (s.extensionData) s.extensionData = shuffleKeys(s.extensionData, rng);
  s.effects = shuffleKeys(s.effects, rng);
  s.savedPresets = shuffleKeys(s.savedPresets, rng);
  s.livePages = shuffleKeys(s.livePages, rng);
  s.savedPositions = shuffleKeys(s.savedPositions, rng);
  s.globalBases = shuffleKeys(s.globalBases, rng);
  s.activeSectionMembers = shuffleKeys(s.activeSectionMembers, rng);
  s.liveControllers = shuffleKeys(s.liveControllers, rng);
  return fixtures;
};

/** Only the volatile fields: `clockEpoch` and every group's `expanded`. */
const volatileOnly: StateMutator = (s) => {
  s.clockEpoch += 12_345;
  for (const g of groupsOf(s.sceneNodes)) g.expanded = !g.expanded;
  return [];
};

// ── Content changes ──────────────────────────────────────────────────────────

/** A random fixture, or false when the project has none. */
const someFixture = (s: ProjectState, rng: Rng): Fixture | false => {
  const all = collectFixtures(s.sceneNodes);
  return all.length ? pickOf(rng, all) : false;
};

const channelValue: StateMutator = (s, rng) => {
  const f = someFixture(s, rng);
  if (!f || !f.channels.length) return false;
  const cfg = pickOf(rng, f.channels).chaserConfig;
  cfg.stepValues = cfg.stepValues.length ? [((cfg.stepValues[0] ?? 0) + 1) % 256, ...cfg.stepValues.slice(1)] : [1];
  return [f];
};

const channelRange: StateMutator = (s, rng) => {
  const f = someFixture(s, rng);
  if (!f || !f.channels.length) return false;
  const ch = pickOf(rng, f.channels);
  ch.rangeMax = (ch.rangeMax ?? 255) === 200 ? 201 : 200;
  return [f];
};

const fixtureName: StateMutator = (s, rng) => {
  const f = someFixture(s, rng);
  if (!f) return false;
  f.name = `${f.name}·`;
  return [f];
};

const fixturePosition: StateMutator = (s, rng) => {
  const f = someFixture(s, rng);
  if (!f) return false;
  f.fixturePosition = { ...f.fixturePosition, x: f.fixturePosition.x + 0.001 };
  return [f];
};

const fixtureExtensionData: StateMutator = (s, rng) => {
  const f = someFixture(s, rng);
  if (!f) return false;
  f.extensionData = { ...f.extensionData, 'hash.test': { touched: (f.extensionData?.['hash.test']?.touched as number ?? 0) + 1 } };
  return [f];
};

const kindConfig: StateMutator = (s) => {
  const f = collectFixtures(s.sceneNodes).find(x => x.kind);
  if (!f?.kind) return false;
  f.kind = { ...f.kind, config: { ...(f.kind.config as object), hashTestExtra: 1 } };
  return [f];
};

const groupName: StateMutator = (s, rng) => {
  const groups = groupsOf(s.sceneNodes);
  if (!groups.length) return false;
  const g = pickOf(rng, groups);
  g.name = `${g.name}·`;
  return [];
};

/** Adds a link to (or removes one from) a group. */
const groupLink: StateMutator = (s, rng) => {
  const groups = groupsOf(s.sceneNodes);
  if (!groups.length) return false;
  const g = pickOf(rng, groups);
  if (g.links.length) {
    g.setLinks(g.links.slice(1));
    return [];
  }
  const candidate = collectFixtures(s.sceneNodes).find(f => f.parent !== g);
  if (!candidate) return false;
  g.setLinks([candidate]);
  return [];
};

/** Swaps two different nodes of the root list (or of a group). */
const nodeOrder: StateMutator = (s, rng) => {
  const lists = [s.sceneNodes, ...groupsOf(s.sceneNodes).map(g => g.children)].filter(l => l.length >= 2);
  if (!lists.length) return false;
  const list = pickOf(rng, lists);
  const i = Math.floor(rng.next() * list.length);
  const j = (i + 1 + Math.floor(rng.next() * (list.length - 1))) % list.length;
  [list[i], list[j]] = [list[j]!, list[i]!];
  return [];
};

const presetField: StateMutator = (s, rng) => {
  if (!s.savedPresets.length) return false;
  const p = pickOf(rng, s.savedPresets);
  p.name = `${p.name}·`;
  return [];
};

const effectParam: StateMutator = (s, rng) => {
  if (!s.effects.length) return false;
  const e = pickOf(rng, s.effects);
  e.motion.timing.speed.beatValue += 1;
  return [];
};

const bpm: StateMutator = (s) => {
  s.globalBpm += 1;
  return [];
};

const projectExtensionData: StateMutator = (s) => {
  s.extensionData = { ...s.extensionData, 'hash.test': { value: 1 } };
  return [];
};

const livePageName: StateMutator = (s, rng) => {
  if (!s.livePages.length) return false;
  const p = pickOf(rng, s.livePages);
  p.name = `${p.name}·`;
  return [];
};

const selectedPreset: StateMutator = (s) => {
  if (!s.savedPresets.length) return false;
  const other = s.savedPresets.find(p => p.id !== s.selectedPresetId);
  s.selectedPresetId = other ? other.id : null;
  return [];
};

const globalBase: StateMutator = (s) => {
  s.globalBases = { ...s.globalBases, ZOOM: (s.globalBases.ZOOM ?? 0) + 1 };
  return [];
};

// ── Variant list ─────────────────────────────────────────────────────────────

/** Every variant (same content first, then single-field content changes). */
export const STATE_VARIANTS: readonly StateVariant[] = [
  { name: 'rebuilt, shuffled nested keys', changesContent: false, mutate: shuffleNested },
  { name: 'clockEpoch / group expanded only', changesContent: false, mutate: volatileOnly },
  { name: 'channel value', changesContent: true, mutate: channelValue },
  { name: 'channel range', changesContent: true, mutate: channelRange },
  { name: 'fixture name', changesContent: true, mutate: fixtureName },
  { name: 'fixture position', changesContent: true, mutate: fixturePosition },
  { name: 'fixture extension data', changesContent: true, mutate: fixtureExtensionData },
  { name: 'kind config', changesContent: true, mutate: kindConfig },
  { name: 'group name', changesContent: true, mutate: groupName },
  { name: 'group link', changesContent: true, mutate: groupLink },
  { name: 'node order', changesContent: true, mutate: nodeOrder },
  { name: 'preset field', changesContent: true, mutate: presetField },
  { name: 'effect param', changesContent: true, mutate: effectParam },
  { name: 'bpm', changesContent: true, mutate: bpm },
  { name: 'project extension data', changesContent: true, mutate: projectExtensionData },
  { name: 'live page name', changesContent: true, mutate: livePageName },
  { name: 'selected preset', changesContent: true, mutate: selectedPreset },
  { name: 'global base', changesContent: true, mutate: globalBase },
];

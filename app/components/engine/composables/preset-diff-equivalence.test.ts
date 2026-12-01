// @vitest-environment node
/**
 * `extractCategories` / `hasCategoryChanges` against the previous
 * implementation (kept verbatim below, only here): randomized projects with
 * groups, presets and effects must give identical rows (order, labels,
 * fixture order); plus scaling at 100k fixtures.
 */
import { describe, expect, it } from 'vitest';
import type { Fixture } from '~/utils/engine/core/fixture';
import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';
import type { ChannelCategoryKey } from '~/utils/engine/channel-categories';
import { createEffect, createMotionSegment, isEffectEmpty } from '~/utils/effects/defaults';
import type { Effect } from '~/utils/effects/types';
import type {
  Preset,
  PresetCategory,
  PresetCategoryType,
  PresetChannelSnapshot,
} from '~/utils/engine/preset-types';
import {
  createFixtureSetIndex,
  describeFixtureSet,
  formatPresetSetLabel,
  type FixtureSetDescription,
} from '~/utils/engine/fixture-set-label';
import { linearBudgetMs, makeFixtures, seededRandom, timeMs } from '~/utils/engine/perf-test-helpers';
import {
  getCategoryType,
  getChannelFingerprint,
  isChannelProgrammed,
} from './preset-helpers';
import {
  chaserConfigDiffers,
  effectContentFingerprint,
  effectSlotKey,
  slotKeyFixture,
  snapshotChaserConfig,
  presetTypeForEffectCategory,
  snapshotEffectForPreset,
} from './preset-effects';
import { extractCategories, hasCategoryChanges } from './preset-diff';

type FixtureId = string | number;

// ═══ Previous implementation (reference only) ═════════════════════════════════

/** Every group of the scene tree, depth-first in sidebar order. */
function oldAllGroups(nodes: readonly SceneNode[]): FixtureGroup[] {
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
function oldDescribeFixtureSet(
  fixtureIds: readonly FixtureId[],
  nameOf: (id: FixtureId) => string | undefined,
  nodes: readonly SceneNode[] = [],
): FixtureSetDescription {
  const ids = [...new Set(fixtureIds)];
  const set = new Set(ids.map(String));
  const firstName = (ids.length > 0 ? nameOf(ids[0]!) : undefined) ?? 'Fixture';

  // Groups whose every member is in the set, largest first.
  const contained = oldAllGroups(nodes)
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


// ─── Internal types ───────────────────────────────────────────────────────────

interface GroupEntry {
  type: PresetCategoryType;
  fixtureIds: (string | number)[];
  fixtureNames: string[];
  channels: PresetChannelSnapshot[];
  /** Effect snapshot of an effect row (channel rows have none). */
  effect?: Effect;
}

// ─── Group label resolution ───────────────────────────────────────────────────

/** Row label from the shared fixture-set naming (same rules as the effect timeline). */
function resolveGroupLabel(
  fixtureIds: (string | number)[],
  fixtureNames: string[],
  nodes?: SceneNode[]
): string {
  const names = new Map(fixtureIds.map((id, i) => [id, fixtureNames[i]] as const));
  return formatPresetSetLabel(oldDescribeFixtureSet(fixtureIds, id => names.get(id), nodes));
}

// ─── Preset flattening ────────────────────────────────────────────────────────

/** One effect row of the active preset. */
interface PresetEffectEntry {
  effect: Effect;
  fixtureIds: (string | number)[];
}

function buildPresetIndex(activePreset: Preset): {
  channels: Map<string, PresetChannelSnapshot>;
  effects: Map<string, PresetEffectEntry>;
} {
  // key: `${fixtureId}:${channelIndex}` → snapshot
  const channels = new Map<string, PresetChannelSnapshot>();
  // key: `effectSlotKey` (fixture × category × layer) → effect row (empty "no effect" markers skipped)
  const effects = new Map<string, PresetEffectEntry>();

  for (const cat of activePreset.categories) {
    const effect = cat.effect && !isEffectEmpty(cat.effect) ? cat.effect : null;
    const entry = effect ? { effect, fixtureIds: cat.fixtureIds } : null;
    for (const fixId of cat.fixtureIds) {
      for (const ch of cat.channels) {
        channels.set(`${fixId}:${ch.channelIndex}`, ch);
      }
      if (entry) effects.set(effectSlotKey(fixId, entry.effect), entry);
    }
  }

  return { channels, effects };
}

// ─── Channel diffing ──────────────────────────────────────────────────────────

function diffChannels(
  fixtures: Fixture[],
  fixtureMap: Map<string | number, string>,
  presetChannels: Map<string, PresetChannelSnapshot>,
  activePreset: Preset | null,
  groupMap: Map<string, GroupEntry>
): void {
  for (const fixture of fixtures) {
    const changesByCat = new Map<PresetCategoryType, PresetChannelSnapshot[]>();

    for (let i = 0; i < fixture.channels.length; i++) {
      const ch = fixture.channels[i]!;
      const cat = getCategoryType(ch.type);
      const isProgrammed = isChannelProgrammed(ch);
      // Key by channelIndex to distinguish e.g. 8 RED channels on an LED bar.
      const presetKey = `${fixture.id}:${i}`;
      const presetSnap = presetChannels.get(presetKey);

      if (isProgrammed) {
        const snap: PresetChannelSnapshot = {
          channelIndex: i,
          channelType: ch.type,
          stepValues: [...ch.chaserConfig.stepValues],
          chaserConfig: snapshotChaserConfig(ch.chaserConfig),
        };

        if (activePreset) {
          let differs = !presetSnap;
          if (presetSnap) {
            if (snap.stepValues.join(',') !== presetSnap.stepValues.join(',')) differs = true;

            // Only the programmed properties count (activeEditStep is UI state).
            const a = snap.chaserConfig;
            const b = presetSnap.chaserConfig;
            if (a && b) {
              if (chaserConfigDiffers(a, b)) differs = true;
            } else if (a !== b) {
              differs = true;
            }
          }
          if (differs) {
            if (!changesByCat.has(cat)) changesByCat.set(cat, []);
            changesByCat.get(cat)!.push(snap);
          }
        } else {
          if (!changesByCat.has(cat)) changesByCat.set(cat, []);
          changesByCat.get(cat)!.push(snap);
        }
      } else if (activePreset && presetSnap) {
        // Channel is NOT programmed in live (it's at default).
        // If the preset snap ALSO represents the default value, then there is no diff!
        const isPresetDefault = presetSnap.stepValues.every((v) => v === ch.defaultValue) &&
                                (!presetSnap.chaserConfig || presetSnap.chaserConfig.stepsCount <= 1);
        
        if (!isPresetDefault) {
          // Channel reverted to default while preset had a NON-DEFAULT value -> show as change
          if (!changesByCat.has(cat)) changesByCat.set(cat, []);
          changesByCat.get(cat)!.push({
            channelIndex: i,
            channelType: ch.type,
            stepValues: [ch.defaultValue],
            chaserConfig: undefined,
          });
        }
      }
    }

    for (const [cat, snapshots] of changesByCat) {
      const fingerprint = getChannelFingerprint(snapshots);
      const key = `channel__${cat}__${fingerprint}`;

      if (groupMap.has(key)) {
        const entry = groupMap.get(key)!;
        if (!entry.fixtureIds.includes(fixture.id)) {
          entry.fixtureIds.push(fixture.id);
          entry.fixtureNames.push(fixture.name);
        }
      } else {
        groupMap.set(key, {
          type: cat,
          fixtureIds: [fixture.id],
          fixtureNames: [fixture.name],
          channels: snapshots,
        });
      }
    }
  }
}


// ─── Effect diffing ───────────────────────────────────────────────────────────

/**
 * Adds one effect row (one per effect id and kind; a second hit only adds
 * fixtures). `removed` rows are "no effect" markers, kept apart from a live
 * row of the same id.
 */
function upsertEffectRow(
  groupMap: Map<string, GroupEntry>,
  fixtureMap: Map<string | number, string>,
  fixtureIds: (string | number)[],
  snap: Effect,
  kind: 'live' | 'removed' = 'live',
): void {
  const key = `effect__${kind}__${snap.category}__${snap.layer}__${snap.id}`;
  let entry = groupMap.get(key);
  if (!entry) {
    entry = { type: presetTypeForEffectCategory(snap.category), fixtureIds: [], fixtureNames: [], channels: [], effect: snap };
    groupMap.set(key, entry);
  }
  for (const id of fixtureIds) {
    if (entry.fixtureIds.includes(id)) continue;
    entry.fixtureIds.push(id);
    entry.fixtureNames.push(fixtureMap.get(id) ?? String(id));
  }
}

/** True when two fixture lists hold the same ids (order ignored). */
function sameFixtureSet(a: readonly (string | number)[], b: readonly (string | number)[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every(id => set.has(id));
}

/**
 * Effect rows. Without `activePreset` every non-empty live effect touching
 * the fixtures becomes one row (capture). With it, only differences:
 * - a live effect counts as unchanged when all its (relevant) fixtures map to
 *   one preset effect of the same category with equal content and exactly
 *   the same fixture set — any other case emits the whole live effect, since
 *   motion is spatial over the effect's fixture set;
 * - fixtures whose preset effect is no longer covered by any live effect of
 *   that category get an empty "no effect" marker row.
 */
function diffEffects(
  effects: readonly Effect[],
  fixtureMap: Map<string | number, string>,
  presetEffects: Map<string, PresetEffectEntry>,
  activePreset: Preset | null,
  groupMap: Map<string, GroupEntry>,
): void {
  // `effectSlotKey` keys covered by a live, non-empty effect.
  const covered = new Set<string>();

  for (const effect of effects) {
    if (isEffectEmpty(effect)) continue;
    const relevant = effect.fixtureIds.filter(id => fixtureMap.has(id));
    if (relevant.length === 0) continue;
    for (const id of relevant) covered.add(effectSlotKey(id, effect));

    if (activePreset) {
      const entries = new Set(relevant.map(id => presetEffects.get(effectSlotKey(id, effect))));
      const [only] = entries;
      const unchanged = entries.size === 1 && !!only
        && sameFixtureSet(only.fixtureIds.filter(id => fixtureMap.has(id)), relevant)
        && effectContentFingerprint(only.effect) === effectContentFingerprint(effect);
      if (unchanged) continue;
    }
    upsertEffectRow(groupMap, fixtureMap, relevant, snapshotEffectForPreset(effect));
  }

  if (!activePreset) return;

  // Removed: preset effects whose fixtures lost their effect in that category.
  const removed = new Map<PresetEffectEntry, (string | number)[]>();
  for (const [key, entry] of presetEffects) {
    if (covered.has(key)) continue;
    const fId = slotKeyFixture(key);
    const id = entry.fixtureIds.find(f => String(f) === fId);
    if (id === undefined || !fixtureMap.has(id)) continue;
    if (!removed.has(entry)) removed.set(entry, []);
    removed.get(entry)!.push(id);
  }
  for (const [entry, ids] of removed) {
    const category: ChannelCategoryKey = entry.effect.category;
    upsertEffectRow(groupMap, fixtureMap, ids, createEffect(category, entry.effect.layer, [], entry.effect.id), 'removed');
  }
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Extracts programmed channel state AND the effects (motion + texture) of the
 * given fixtures and groups them into PresetCategory entries: channel rows
 * grouped by identical values, one effect row per effect.
 *
 * When `activePreset` is provided the result only contains rows that *differ*
 * from the preset, making it suitable for the "unsaved changes" UI and for
 * variants.
 */
function oldExtractCategories(
  fixtures: Fixture[],
  effects: readonly Effect[] = [],
  activePreset: Preset | null = null,
  nodes?: SceneNode[]
): PresetCategory[] {
  const groupMap = new Map<string, GroupEntry>();
  const fixtureMap = new Map<string | number, string>(fixtures.map((f) => [f.id, f.name]));

  const { channels: presetChannels, effects: presetEffects } = activePreset
    ? buildPresetIndex(activePreset)
    : { channels: new Map(), effects: new Map() };

  diffChannels(fixtures, fixtureMap, presetChannels, activePreset, groupMap);
  diffEffects(effects, fixtureMap, presetEffects, activePreset, groupMap);

  return Array.from(groupMap.values()).map(({ type, fixtureIds, fixtureNames, channels, effect }) => {
    const row: PresetCategory = {
      type,
      label: resolveGroupLabel(fixtureIds, fixtureNames, nodes),
      fixtureIds,
      channels,
    };
    if (effect) row.effect = effect;
    return row;
  });
}

// ═══ Tests ════════════════════════════════════════════════════════════════════

/** Random step values from a small pool so rows group fixtures together. */
function randomize(fixtures: Fixture[], r: () => number, density: number) {
  for (const f of fixtures) {
    for (const ch of f.channels) {
      const roll = r();
      if (roll < density) {
        ch.chaserConfig.stepValues = [Math.floor(r() * 4) * 60];
        ch.chaserConfig.stepsCount = 1;
      } else if (roll < density * 1.2) {
        ch.chaserConfig.stepValues = [0, 255];
        ch.chaserConfig.stepsCount = 2;
      } else {
        ch.chaserConfig.stepValues = [ch.defaultValue];
        ch.chaserConfig.stepsCount = 1;
      }
    }
  }
}

/** Random nested groups over the fixtures (some fixtures stay loose, some linked). */
function randomTree(fixtures: Fixture[], r: () => number): SceneNode[] {
  const root: SceneNode[] = [];
  let i = 0;
  let g = 0;
  while (i < fixtures.length) {
    if (r() < 0.3) { root.push(fixtures[i++]!); continue; }
    const group = new FixtureGroup(`g${g++}`, `Group ${g}`);
    const n = 1 + Math.floor(r() * 6);
    for (let k = 0; k < n && i < fixtures.length; k++) group.addChild(fixtures[i++]!);
    if (r() < 0.3) {
      const inner = new FixtureGroup(`g${g++}`, `Inner ${g}`);
      for (let k = 0; k < 2 && i < fixtures.length; k++) inner.addChild(fixtures[i++]!);
      group.addChild(inner);
    }
    if (r() < 0.2 && i > 0) {
      const linked = fixtures[Math.floor(r() * i)]!;
      if (linked.parent !== group) group.addLink(linked);
    }
    root.push(group);
  }
  return root;
}

/** Random non-empty / empty effects over random fixture subsets. */
function randomEffects(fixtures: Fixture[], r: () => number): Effect[] {
  const cats: ChannelCategoryKey[] = ['intensity', 'color', 'position'];
  const out: Effect[] = [];
  const n = Math.floor(r() * 5);
  for (let e = 0; e < n; e++) {
    const ids = fixtures.filter(() => r() < 0.3).map(f => f.id);
    const effect = createEffect(cats[Math.floor(r() * cats.length)]!, 'motion', ids, `e${e}`);
    if (r() < 0.8) effect.motion.items = [createMotionSegment('travel', { id: `e${e}-seg` })];
    effect.motion.timing.speed.beatValue = 1 + Math.floor(r() * 3);
    out.push(effect);
  }
  return out;
}

/** Preset captured from the current state (old implementation). */
function capture(fixtures: Fixture[], effects: Effect[], nodes: SceneNode[]): Preset {
  return { id: 'p', name: 'P', createdAt: '', categories: oldExtractCategories(fixtures, effects, null, nodes) };
}

describe('extractCategories equivalence', () => {
  it('matches the previous implementation on random projects', () => {
    const r = seededRandom(1234);
    for (let round = 0; round < 150; round++) {
      const fixtures = makeFixtures(5 + Math.floor(r() * 40), `r${round}-`);
      // Some numeric ids: String(id) matching in the removed-effect pass.
      fixtures.forEach((f, i) => { if (i % 7 === 3) f.id = 100000 + i; });
      const nodes = randomTree(fixtures, r);
      randomize(fixtures, r, 0.3);
      let effects = randomEffects(fixtures, r);
      const preset = r() < 0.7 ? capture(fixtures, effects, nodes) : null;
      // Change part of the state after the capture.
      if (r() < 0.8) randomize(fixtures.filter(() => r() < 0.3), r, 0.4);
      if (r() < 0.5) effects = r() < 0.5 ? randomEffects(fixtures, r) : effects.slice(1);
      // Duplicate fixture ids in a preset row / effect (defensive paths).
      if (preset && preset.categories[0] && r() < 0.3) preset.categories[0].fixtureIds.push(preset.categories[0].fixtureIds[0]!);
      const subset = r() < 0.3 ? fixtures.filter(() => r() < 0.6) : fixtures;
      const want = oldExtractCategories(subset, effects, preset, nodes);
      const got = extractCategories(subset, effects, preset, nodes);
      expect(got).toStrictEqual(want);
      expect(hasCategoryChanges(subset, effects, preset)).toBe(want.length > 0);
      expect(hasCategoryChanges(subset, effects, null)).toBe(oldExtractCategories(subset, effects, null, nodes).length > 0);
    }
  }, 60_000);

  it('labels sets against groups like before', () => {
    const r = seededRandom(99);
    for (let round = 0; round < 300; round++) {
      const fixtures = makeFixtures(30, `l${round}-`);
      const nodes = randomTree(fixtures, r);
      // Whole groups, groups plus extras, singles, mixed sets, duplicates.
      const ids = fixtures.filter(() => r() < [0.05, 0.3, 0.7, 1][round % 4]!).map(f => f.id);
      if (ids.length > 0 && r() < 0.2) ids.push(ids[0]!);
      const nameOf = (id: FixtureId) => (String(id).endsWith('3') ? undefined : `N${id}`);
      const index = createFixtureSetIndex(nodes);
      const want: FixtureSetDescription = oldDescribeFixtureSet(ids, nameOf, nodes);
      expect(describeFixtureSet(ids, nameOf, nodes)).toStrictEqual(want);
      expect(describeFixtureSet(ids, nameOf, nodes, index)).toStrictEqual(want);
    }
  }, 60_000);
});

describe('extractCategories scaling', () => {
  /** `groups` strips of `perGroup` fixtures. */
  function strips(fixtures: Fixture[], perGroup: number): SceneNode[] {
    const root: SceneNode[] = [];
    for (let g = 0; g * perGroup < fixtures.length; g++) {
      const group = new FixtureGroup(`g${g}`, `Strip ${g}`);
      for (let h = 0; h < perGroup && g * perGroup + h < fixtures.length; h++) group.addChild(fixtures[g * perGroup + h]!);
      root.push(group);
    }
    return root;
  }

  it('one row over 100k fixtures (all equal): no per-row id scan', () => {
    const fixtures = makeFixtures(100_000, 'f', true);
    const root = strips(fixtures, 50);
    // One channel per fixture keeps the linear part cheap; the old per-row
    // `includes` is O(fixtures²) regardless.
    fixtures.forEach(f => {
      f.channels = [f.channels[1]!];
      f.channels[0]!.chaserConfig.stepValues = [200];
    });
    let rows = 0;
    const ms = timeMs(() => { rows = extractCategories(fixtures, [], null, root).length; });
    const hasMs = timeMs(() => { expect(hasCategoryChanges(fixtures, [], null)).toBe(true); });
    const sample = fixtures.slice(0, 10_000);
    const oldMs = timeMs(() => oldExtractCategories(sample, [], null, root));
    console.info(`[perf] preset capture, 1 row × 100k fixtures: new ${ms.toFixed(0)} ms (${rows} rows), hasCategoryChanges ${hasMs.toFixed(2)} ms; old on 10k fixtures ${oldMs.toFixed(0)} ms`);
    expect(rows).toBe(1);
    // Snapshots + fingerprints per fixture: a few reference passes; the old
    // per-row id scan is O(fixtures²) and far beyond this.
    expect(ms).toBeLessThan(linearBudgetMs(fixtures.length));
    expect(hasMs).toBeLessThan(linearBudgetMs(fixtures.length));
    // Right after saving / recalling: no difference, the check reads everything.
    const preset: Preset = { id: 'p', name: 'P', createdAt: '', categories: extractCategories(fixtures, [], null, root) };
    const cleanMs = timeMs(() => { expect(hasCategoryChanges(fixtures, [], preset)).toBe(false); });
    const cleanOldMs = timeMs(() => { expect(oldExtractCategories(fixtures, [], preset, root).length).toBe(0); });
    // Linear in both versions (no rows → no labels / id scans): logged only.
    console.info(`[perf] unsaved-changes check, 100k fixtures, no difference: hasCategoryChanges ${cleanMs.toFixed(0)} ms, old extractCategories ${cleanOldMs.toFixed(0)} ms`);
  }, 180_000);

  it('20k rows (every fixture differs) in 400 groups: labels without a group walk per row', () => {
    const fixtures = makeFixtures(20_000, 'f', true);
    const root = strips(fixtures, 50);
    fixtures.forEach(f => { f.channels[0]!.chaserConfig.stepValues = [10]; });
    const preset: Preset = { id: 'p', name: 'P', createdAt: '', categories: extractCategories(fixtures, [], null, root) };
    fixtures.forEach((f, i) => {
      f.channels[1]!.chaserConfig.stepValues = [1 + (i % 250)];
      f.channels[2]!.chaserConfig.stepValues = [1 + (Math.floor(i / 250) % 250)];
    });
    let rows = 0;
    const ms = timeMs(() => { rows = extractCategories(fixtures, [], preset, root).length; });
    const hasMs = timeMs(() => { expect(hasCategoryChanges(fixtures, [], preset)).toBe(true); });
    const sample = fixtures.slice(0, 1_000);
    const oldMs = timeMs(() => oldExtractCategories(sample, [], preset, root));
    console.info(`[perf] preset diff, ${rows} rows × 1 fixture, 400 groups: new ${ms.toFixed(0)} ms, hasCategoryChanges ${hasMs.toFixed(1)} ms; old on 1k fixtures ${oldMs.toFixed(0)} ms`);
    expect(rows).toBe(20_000);
    // Budget of a 100k pass: the old label walk is ~rows × members here.
    expect(ms).toBeLessThan(linearBudgetMs(100_000));
  }, 180_000);

  it('unprogrammed channels outside the preset cost no per-channel key (unsaved-changes check after every command)', () => {
    // 100k fixtures × 3 channels, nothing programmed, no preset: the common
    // state of a large rig. The former diff built a `${id}:${i}` key per channel.
    const fixtures = makeFixtures(100_000, 'f', true);
    for (const f of fixtures) for (const ch of f.channels) ch.chaserConfig.stepValues = [ch.defaultValue ?? 0];
    let oldMs = Infinity;
    let ms = Infinity;
    for (let k = 0; k < 3; k++) {
      oldMs = Math.min(oldMs, timeMs(() => { expect(oldExtractCategories(fixtures, [], null).length).toBe(0); }));
      ms = Math.min(ms, timeMs(() => { expect(extractCategories(fixtures, [], null).length).toBe(0); }));
    }
    console.info(`[perf] unsaved-changes diff, 300k unprogrammed channels: ${ms.toFixed(1)} ms (old ${oldMs.toFixed(1)} ms)`);
    expect(ms).toBeLessThan(oldMs / 2);
  }, 60_000);
});

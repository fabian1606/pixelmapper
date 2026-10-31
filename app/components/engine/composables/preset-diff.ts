import type { Fixture } from '~/utils/engine/core/fixture';
import type { ChannelCategoryKey } from '~/utils/engine/channel-categories';
import { createEffect, isEffectEmpty } from '~/utils/effects/defaults';
import type { Effect } from '~/utils/effects/types';
import type {
  Preset,
  PresetCategory,
  PresetCategoryType,
  PresetChannelSnapshot,
} from '~/utils/engine/preset-types';
import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';
import {
  getCategoryType,
  getChannelFingerprint,
  isChannelProgrammed,
} from './preset-helpers';
import {
  chaserConfigDiffers,
  effectContentFingerprint,
  snapshotChaserConfig,
  presetTypeForEffectCategory,
  snapshotEffectForPreset,
} from './preset-effects';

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

function resolveGroupLabel(
  fixtureIds: (string | number)[],
  fixtureNames: string[],
  nodes?: SceneNode[]
): string {
  if (nodes) {
    const groups: FixtureGroup[] = [];
    const traverse = (nodeList: SceneNode[]) => {
      for (const node of nodeList) {
        if (node instanceof FixtureGroup) {
          groups.push(node);
          traverse(node.children);
        }
      }
    };
    traverse(nodes);

    const matchingGroup = groups.find((g) => {
      const groupFixtures = g.getAllFixtures();
      return (
        groupFixtures.length > 0 &&
        groupFixtures.length === fixtureIds.length &&
        groupFixtures.every((gf) => fixtureIds.includes(gf.id as string | number))
      );
    });

    if (matchingGroup) return `${matchingGroup.name} (Group)`;

    for (const g of groups) {
      const groupFixtures = g.getAllFixtures();
      if (groupFixtures.length === 0) continue;
      const allInGroup = groupFixtures.every((gf) => fixtureIds.includes(gf.id as string | number));
      if (allInGroup && fixtureIds.length > groupFixtures.length) {
        const extra = fixtureIds.length - groupFixtures.length;
        return `${g.name} (Group) + ${extra} more`;
      }
    }
  }

  return fixtureNames.length === 1
    ? (fixtureNames[0] ?? 'Fixture')
    : `${fixtureNames[0] ?? 'Fixture'} + ${fixtureNames.length - 1} more`;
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
  // key: `${fixtureId}:${effectCategory}` → effect row (empty "no effect" markers skipped)
  const effects = new Map<string, PresetEffectEntry>();

  for (const cat of activePreset.categories) {
    const effect = cat.effect && !isEffectEmpty(cat.effect) ? cat.effect : null;
    const entry = effect ? { effect, fixtureIds: cat.fixtureIds } : null;
    for (const fixId of cat.fixtureIds) {
      for (const ch of cat.channels) {
        channels.set(`${fixId}:${ch.channelIndex}`, ch);
      }
      if (entry) effects.set(`${fixId}:${entry.effect.category}`, entry);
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
  const key = `effect__${kind}__${snap.category}__${snap.id}`;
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
  // `${fixtureId}:${category}` keys covered by a live, non-empty effect.
  const covered = new Set<string>();

  for (const effect of effects) {
    if (isEffectEmpty(effect)) continue;
    const relevant = effect.fixtureIds.filter(id => fixtureMap.has(id));
    if (relevant.length === 0) continue;
    for (const id of relevant) covered.add(`${id}:${effect.category}`);

    if (activePreset) {
      const entries = new Set(relevant.map(id => presetEffects.get(`${id}:${effect.category}`)));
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
    const fId = key.slice(0, key.lastIndexOf(':'));
    const id = entry.fixtureIds.find(f => String(f) === fId);
    if (id === undefined || !fixtureMap.has(id)) continue;
    if (!removed.has(entry)) removed.set(entry, []);
    removed.get(entry)!.push(id);
  }
  for (const [entry, ids] of removed) {
    const category: ChannelCategoryKey = entry.effect.category;
    upsertEffectRow(groupMap, fixtureMap, ids, createEffect(category, [], entry.effect.id), 'removed');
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
export function extractCategories(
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

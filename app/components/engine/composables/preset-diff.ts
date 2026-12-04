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
import type { SceneNode } from '~/utils/engine/core/group';
import { describeFixtureSet, formatPresetSetLabel } from '~/utils/engine/fixture-set-label';
import {
  getCategoryType,
  getChannelFingerprint,
  isChannelProgrammed,
} from './preset-helpers';
import {
  chaserConfigDiffers,
  effectContentFingerprint,
  effectHasContent,
  effectSlotKey,
  slotKeyFixture,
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

/** Row label from the shared fixture-set naming (same rules as the effect timeline). */
function resolveGroupLabel(
  fixtureIds: (string | number)[],
  fixtureNames: string[],
  nodes?: SceneNode[]
): string {
  const names = new Map(fixtureIds.map((id, i) => [id, fixtureNames[i]] as const));
  return formatPresetSetLabel(describeFixtureSet(fixtureIds, id => names.get(id), nodes));
}

// ─── Preset flattening ────────────────────────────────────────────────────────

/** One effect row of the active preset. */
interface PresetEffectEntry {
  effect: Effect;
  fixtureIds: (string | number)[];
}

/** Options of `extractCategories`. */
export interface ExtractOptions {
  /**
   * Also emit `steps` effects that only hold step gradients (and compare
   * them against the preset's). Off for saving ordinary presets, which keep
   * gradients baked into their channel rows; on for the unsaved changes, so
   * a programmed gradient can become a values layer (preset-layers plan
   * §4.2) and an applied gradient layer is not an unsaved change.
   */
  stepGradients?: boolean;
}

/** True when an effect takes part in the diff (see `ExtractOptions`). */
function counts(effect: Effect, stepGradients: boolean): boolean {
  return stepGradients ? effectHasContent(effect) : !isEffectEmpty(effect);
}

function buildPresetIndex(activePreset: Preset, stepGradients: boolean): {
  channels: Map<string, PresetChannelSnapshot>;
  effects: Map<string, PresetEffectEntry>;
} {
  // key: `${fixtureId}:${channelIndex}` → snapshot
  const channels = new Map<string, PresetChannelSnapshot>();
  // key: `effectSlotKey` (fixture × category × layer) → effect row (empty "no effect" markers skipped)
  const effects = new Map<string, PresetEffectEntry>();

  for (const cat of activePreset.categories) {
    const effect = cat.effect && counts(cat.effect, stepGradients) ? cat.effect : null;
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

/** `${fixtureId}|${type}` of every channel row in the diff so far. */
function channelChangeKeys(groupMap: Map<string, GroupEntry>): Set<string> {
  const keys = new Set<string>();
  for (const entry of groupMap.values()) {
    if (entry.channels.length === 0) continue;
    for (const id of entry.fixtureIds) keys.add(`${id}|${entry.type}`);
  }
  return keys;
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
  stepGradients: boolean,
): void {
  // `effectSlotKey` keys covered by a live, non-empty effect.
  const covered = new Set<string>();
  // `${fixtureId}|${type}` of the channel rows already in the diff; built
  // lazily, only for gradient-only effects (see below).
  let changedChannels: Set<string> | null = null;

  for (const effect of effects) {
    if (!counts(effect, stepGradients)) continue;
    const relevant = effect.fixtureIds.filter(id => fixtureMap.has(id));
    if (relevant.length === 0) continue;
    for (const id of relevant) covered.add(effectSlotKey(id, effect));

    if (activePreset) {
      const entries = new Set(relevant.map(id => presetEffects.get(effectSlotKey(id, effect))));
      const [only] = entries;
      // A gradient-only effect the preset has no effect row for: ordinary
      // presets store gradients baked into their channel rows, so the
      // gradient is a change only where those values differ (it is then
      // listed with the channel rows, and can become a values layer).
      if (entries.size === 1 && !only && isEffectEmpty(effect)) {
        changedChannels ??= channelChangeKeys(groupMap);
        const type = presetTypeForEffectCategory(effect.category);
        if (!relevant.some(id => changedChannels!.has(`${id}|${type}`))) continue;
      }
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
 * variants. `opts.stepGradients` adds gradient-only `steps` effect rows.
 */
export function extractCategories(
  fixtures: Fixture[],
  effects: readonly Effect[] = [],
  activePreset: Preset | null = null,
  nodes?: SceneNode[],
  opts: ExtractOptions = {},
): PresetCategory[] {
  const stepGradients = opts.stepGradients === true;
  const groupMap = new Map<string, GroupEntry>();
  const fixtureMap = new Map<string | number, string>(fixtures.map((f) => [f.id, f.name]));

  const { channels: presetChannels, effects: presetEffects } = activePreset
    ? buildPresetIndex(activePreset, stepGradients)
    : { channels: new Map(), effects: new Map() };

  diffChannels(fixtures, fixtureMap, presetChannels, activePreset, groupMap);
  diffEffects(effects, fixtureMap, presetEffects, activePreset, groupMap, stepGradients);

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

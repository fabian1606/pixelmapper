import type { Preset, PresetCategory, PresetCategoryType, PresetChannelSnapshot } from '~/utils/engine/preset-types';
import type { Effect } from '~/utils/effects/types';
import { getCategoryType, getChannelFingerprint } from './preset-helpers';
import { effectSlotKey, presetTypeForEffectCategory } from './preset-effects';

/** Per-fixture view of a preset; a variant's entries override its base's. */
interface SnapshotMaps {
  /** `${fId}:${channelIndex}` → channel snapshot. */
  channels: Map<string, { fId: string | number; snap: PresetChannelSnapshot }>;
  /** `${fId}:${effectCategory}` → effect snapshot (shared object per effect row). */
  effects: Map<string, { fId: string | number; snap: Effect }>;
}

function flattenPreset(preset: Preset, maps: SnapshotMaps) {
  for (const cat of preset.categories) {
    for (const fId of cat.fixtureIds) {
      for (const ch of cat.channels) {
        maps.channels.set(`${fId}:${ch.channelIndex}`, { fId, snap: ch });
      }
      if (cat.effect) {
        maps.effects.set(effectSlotKey(fId, cat.effect), { fId, snap: cat.effect });
      }
    }
  }
}

/**
 * Cache keyed on the savedPresets array reference. Cache is auto-invalidated
 * because every preset edit replaces savedPresets.value with a new array (the
 * old WeakMap entry becomes unreachable and is GC'd).
 */
const _resolveCache = new WeakMap<Preset[], Map<string, Preset>>();

/**
 * Recursively resolves a preset by merging it on top of its base preset.
 * The resulting preset contains the combined state of all its parents.
 */
export function resolvePreset(preset: Preset, allPresets: Preset[]): Preset {
  if (!preset.basePresetId) return preset;

  let perArrayCache = _resolveCache.get(allPresets);
  if (perArrayCache) {
    const cached = perArrayCache.get(preset.id);
    if (cached) return cached;
  }

  const base = allPresets.find((p) => p.id === preset.basePresetId);
  if (!base) return preset;

  const resolvedBase = resolvePreset(base, allPresets);

  const maps: SnapshotMaps = { channels: new Map(), effects: new Map() };
  flattenPreset(resolvedBase, maps);
  flattenPreset(preset, maps);

  // Group the merged snapshots back into categories
  const categoriesMap = new Map<string, Omit<PresetCategory, 'label'>>();

  // Process channels
  const fIdToChannels = new Map<string | number, PresetChannelSnapshot[]>();
  for (const { fId, snap } of maps.channels.values()) {
    if (!fIdToChannels.has(fId)) fIdToChannels.set(fId, []);
    fIdToChannels.get(fId)!.push(snap);
  }

  for (const [fId, channels] of fIdToChannels.entries()) {
    // Group channels by category for this fixture
    const catMap = new Map<string, PresetChannelSnapshot[]>();
    for (const ch of channels) {
      const type = getCategoryType(ch.channelType);
      if (!catMap.has(type)) catMap.set(type, []);
      catMap.get(type)!.push(ch);
    }

    // Fingerprint each category segment and group
    for (const [type, snaps] of catMap.entries()) {
      snaps.sort((a, b) => a.channelIndex - b.channelIndex); // Ensure stable order
      const fingerprint = getChannelFingerprint(snaps);
      const key = `channel__${type}__${fingerprint}`;
      
      if (!categoriesMap.has(key)) {
        categoriesMap.set(key, { type: type as PresetCategoryType, fixtureIds: [], channels: snaps });
      }
      categoriesMap.get(key)!.fixtureIds.push(fId);
    }
  }

  // Process effects: fixtures that still share one snapshot object (one
  // effect row of the base or the variant) form one row again, so an effect
  // keeps its id. Empty "no effect" markers are kept: applying them releases
  // the fixtures from their effects in that category.
  const effectRows = new Map<Effect, (string | number)[]>();
  for (const { fId, snap } of maps.effects.values()) {
    if (!effectRows.has(snap)) effectRows.set(snap, []);
    effectRows.get(snap)!.push(fId);
  }
  let effectIdx = 0;
  for (const [snap, fixtureIds] of effectRows) {
    categoriesMap.set(`effect__${effectIdx++}`, {
      type: presetTypeForEffectCategory(snap.category),
      fixtureIds,
      channels: [],
      effect: snap,
    });
  }

  // Map to the final array, providing a dummy label (used internally only)
  const categories: PresetCategory[] = Array.from(categoriesMap.values()).map(c => ({
    ...c,
    label: `Merged (${c.type})`
  }));

  const result: Preset = {
    ...preset,
    categories,
    // The resolved preset acts as a standalone preset, so wipe basePresetId to avoid recursive confusion if used incorrectly
    basePresetId: undefined,
  };

  if (!perArrayCache) {
    perArrayCache = new Map();
    _resolveCache.set(allPresets, perArrayCache);
  }
  perArrayCache.set(preset.id, result);

  return result;
}

/**
 * Effects inside presets (effect-editor plan §4.1).
 *
 * A preset stores every captured `Effect` as its own "effect row"
 * (`PresetCategory` with `channels: []` and `effect` set). One row per effect
 * keeps the effect's id and its whole fixture set together — channel rows
 * group fixtures by identical values, so an effect usually spans several of
 * them, and motion is spatial over the effect's fixture set.
 *
 * Preset rows are typed by `PresetCategoryType` ('color' | 'dimmer' | …),
 * effects by `ChannelCategoryKey` ('color' | 'intensity' | …). The mapping
 * below follows the channel-type sets of `preset-helpers.ts`:
 *
 * | ChannelCategoryKey | PresetCategoryType |
 * |--------------------|--------------------|
 * | intensity          | dimmer             |
 * | color              | color              |
 * | position           | movement           |
 * | beam, shaping      | beam               |
 * | effects, control   | other              |
 *
 * (`preset-helpers` puts GOBO/PRISM/BLADE — the `shaping` channels — into
 * 'beam' and EFFECT/FOG/… into 'other', hence the many-to-one entries.)
 */
import type { ChannelCategoryKey } from '~/utils/engine/channel-categories';
import type { ChannelChaserConfig } from '~/utils/engine/types';
import type { Preset, PresetCategory, PresetCategoryType } from '~/utils/engine/preset-types';
import { cloneEffect, isEffectEmpty } from '~/utils/effects/defaults';
import type { Effect } from '~/utils/effects/types';
import { newUuid } from '~/utils/ids';

type FixtureId = string | number;

// ── Category mapping ─────────────────────────────────────────────────────────

/** Preset row type of every effect category (see the table above). */
export const PRESET_TYPE_BY_EFFECT_CATEGORY: Record<ChannelCategoryKey, PresetCategoryType> = {
  intensity: 'dimmer',
  color: 'color',
  position: 'movement',
  beam: 'beam',
  shaping: 'beam',
  effects: 'other',
  control: 'other',
};

/** Preset row type an effect of `category` is stored under. */
export function presetTypeForEffectCategory(category: ChannelCategoryKey): PresetCategoryType {
  return PRESET_TYPE_BY_EFFECT_CATEGORY[category];
}

/** All effect categories a preset row type covers (inverse of the mapping). */
export function effectCategoriesForPresetType(type: PresetCategoryType): ChannelCategoryKey[] {
  return (Object.keys(PRESET_TYPE_BY_EFFECT_CATEGORY) as ChannelCategoryKey[])
    .filter(key => PRESET_TYPE_BY_EFFECT_CATEGORY[key] === type);
}

// ── Snapshots ────────────────────────────────────────────────────────────────

/** Effect snapshot for a preset row: deep copy, targets stripped (the row owns them). */
export function snapshotEffectForPreset(effect: Effect): Effect {
  return { ...cloneEffect(effect), fixtureIds: [] };
}

/** True for an effect row (as opposed to a channel-value row). */
export function isEffectCategory(category: PresetCategory): boolean {
  return category.channels.length === 0 && !!category.effect;
}

/** JSON with sorted object keys, so equal content always gives the same string. */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj).sort().filter(k => obj[k] !== undefined).map(k => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Fingerprint of an effect's content (category, layer, motion, texture); ignores id and targets. */
export function effectContentFingerprint(effect: Effect): string {
  return stableStringify({ category: effect.category, layer: effect.layer, motion: effect.motion, texture: effect.texture });
}

/**
 * Key of one fixture's effect slot: a fixture has at most one effect per
 * (category, layer). The fixture id comes last so ids containing ':' parse
 * back with `slotKeyFixture`.
 */
export function effectSlotKey(fixtureId: FixtureId, effect: Pick<Effect, 'category' | 'layer'>): string {
  return `${effect.category}:${effect.layer}:${fixtureId}`;
}

/** Fixture id part (as string) of an `effectSlotKey`. */
export function slotKeyFixture(key: string): string {
  return key.split(':').slice(2).join(':');
}

/**
 * Deep copy of a chaser config for a preset snapshot, including the
 * effect-editor fields (`stepLengths`, `playback`, `cycle`).
 */
export function snapshotChaserConfig(cfg: ChannelChaserConfig): ChannelChaserConfig {
  const out: ChannelChaserConfig = {
    ...cfg,
    stepValues: [...cfg.stepValues],
    stepDuration: { ...cfg.stepDuration },
    fadeDuration: { ...cfg.fadeDuration },
  };
  if (cfg.stepLengths) out.stepLengths = [...cfg.stepLengths];
  return out;
}

/**
 * True when two chaser snapshots differ in what they program (ignores
 * `activeEditStep`, which is UI state). Absent `playback` counts as 'loop',
 * absent `cycle` as 0, absent `stepLengths` as "all equal".
 */
export function chaserConfigDiffers(a: ChannelChaserConfig, b: ChannelChaserConfig): boolean {
  if (a.stepsCount !== b.stepsCount) return true;
  if (a.isPlaying !== b.isPlaying) return true;
  if (stableStringify(a.fadeDuration ?? {}) !== stableStringify(b.fadeDuration ?? {})) return true;
  if (stableStringify(a.stepDuration ?? {}) !== stableStringify(b.stepDuration ?? {})) return true;
  if ((a.stepLengths ?? []).join(',') !== (b.stepLengths ?? []).join(',')) return true;
  if ((a.playback ?? 'loop') !== (b.playback ?? 'loop')) return true;
  return (a.cycle ?? 0) !== (b.cycle ?? 0);
}

// ── Applying to the effect list ──────────────────────────────────────────────

/**
 * Effect categories each preset fixture is claimed in: every row claims all
 * categories of its type for its fixtures (plus its snapshot's own category).
 */
function claimedFixtures(preset: Preset): Map<ChannelCategoryKey, Set<FixtureId>> {
  const claimed = new Map<ChannelCategoryKey, Set<FixtureId>>();
  const claim = (key: ChannelCategoryKey, ids: readonly FixtureId[]) => {
    let set = claimed.get(key);
    if (!set) claimed.set(key, (set = new Set()));
    for (const id of ids) set.add(id);
  };
  for (const row of preset.categories) {
    for (const key of effectCategoriesForPresetType(row.type)) claim(key, row.fixtureIds);
    if (row.effect) claim(row.effect.category, row.fixtureIds);
  }
  return claimed;
}

/**
 * Takes the preset's fixtures out of every effect of the categories the
 * preset controls; effects left without fixtures are dropped. Untouched
 * effects keep their object identity, changed ones are copies.
 */
export function releasePresetFixtures(preset: Preset, effects: readonly Effect[]): Effect[] {
  const claimed = claimedFixtures(preset);
  const next: Effect[] = [];
  for (const e of effects) {
    const gone = claimed.get(e.category);
    if (!gone || !e.fixtureIds.some(id => gone.has(id))) {
      next.push(e);
      continue;
    }
    const remaining = e.fixtureIds.filter(id => !gone.has(id));
    if (remaining.length > 0) next.push({ ...cloneEffect(e), fixtureIds: remaining });
  }
  return next;
}

/**
 * The next effect list after applying a preset: the preset's fixtures are
 * released from their effects in the preset's categories, then every
 * non-empty effect snapshot is added with the row's fixtures. A snapshot
 * keeps its id (stable when the same preset is applied again) unless the id
 * is still taken — then it gets a fresh one so ids stay unique.
 */
export function applyPresetEffects(preset: Preset, effects: readonly Effect[]): Effect[] {
  const next = releasePresetFixtures(preset, effects);
  const taken = new Set(next.map(e => e.id));
  for (const row of preset.categories) {
    const snap = row.effect;
    if (!snap || isEffectEmpty(snap) || row.fixtureIds.length === 0) continue;
    const id = snap.id && !taken.has(snap.id) ? snap.id : newUuid();
    taken.add(id);
    next.push({ ...cloneEffect(snap), id, fixtureIds: [...row.fixtureIds] });
  }
  return next;
}

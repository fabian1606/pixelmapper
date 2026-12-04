/**
 * Channel ↔ layer category helpers shared by the layer functions
 * (preset-layers plan §3.2). A layer's category is a `PresetCategoryType`
 * ('color' | 'dimmer' | …); a channel belongs to it by `getCategoryType`,
 * the same rule the preset rows use. Fine channels (16-bit low bytes) are
 * aliases of their coarse channel and never carry layer values.
 */
import type { Channel } from '~/utils/engine/core/channel';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { PresetCategoryType } from '~/utils/engine/preset-types';
import type { ChannelCategoryKey } from '~/utils/engine/channel-categories';
import { getCategoryForType } from '~/utils/engine/channel-categories';
import type { ChannelType } from '~/utils/engine/types';
import { getCategoryType } from '~/components/engine/composables/preset-helpers';
import { effectCategoriesForPresetType, PRESET_TYPE_BY_EFFECT_CATEGORY } from '~/components/engine/composables/preset-effects';
import type { StepGradient } from '~/utils/effects/types';

/** True when `ch` is a (coarse) channel of the preset category `category`. */
export function isCategoryChannel(ch: Channel, category: PresetCategoryType): boolean {
  return !ch.isFine && getCategoryType(ch.type) === category;
}

/** True when the fixture has at least one channel of the category. */
export function fixtureHasCategory(f: Fixture, category: PresetCategoryType): boolean {
  for (const ch of f.channels) if (isCategoryChannel(ch, category)) return true;
  return false;
}

/** Preset row type of an effect category (`intensity` → `dimmer`, …). */
export function presetTypeOfEffectCategory(category: ChannelCategoryKey): PresetCategoryType {
  return PRESET_TYPE_BY_EFFECT_CATEGORY[category];
}

/**
 * Effect category for the step gradients of a values layer: the category of
 * the first stop type that belongs to the preset type (so a gradient on gobo
 * channels lands in `shaping`, not `beam`), else the first effect category
 * of the preset type.
 */
export function gradientEffectCategory(
  category: PresetCategoryType,
  gradients: readonly Pick<StepGradient, 'stops'>[],
): ChannelCategoryKey {
  for (const g of gradients) {
    for (const stop of g.stops) {
      for (const type in stop.values) {
        const key = getCategoryForType(type as ChannelType)?.id;
        if (key && PRESET_TYPE_BY_EFFECT_CATEGORY[key] === category) return key;
      }
    }
  }
  return effectCategoriesForPresetType(category)[0] ?? 'color';
}

/** String key of a fixture id (ids may arrive as number or string). */
export function idKey(id: string | number): string {
  return typeof id === 'string' ? id : String(id);
}

/** Fixtures by id key (one pass over the list). */
export function fixtureIndex(fixtures: readonly Fixture[]): Map<string, Fixture> {
  const out = new Map<string, Fixture>();
  for (const f of fixtures) out.set(idKey(f.id), f);
  return out;
}

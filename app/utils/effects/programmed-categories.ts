/**
 * Which channels and channel categories are programmed — changed from
 * their defaults. Shared by the properties panel (its reset / modified
 * marks), the effect timeline ("all channels" hides untouched categories)
 * and the presets (only programmed channels are captured,
 * `preset-diff.ts`).
 *
 * A category counts as programmed for the fixtures when any of their
 * channels in it plays, has more than one step or a step value off the
 * channel default, or when one of the fixtures is in a non-empty motion /
 * texture effect of the category. Pure, no stores.
 */
import { CHANNEL_CATEGORIES } from '~/utils/engine/channel-categories';
import type { ChannelCategoryKey } from '~/utils/engine/channel-categories';
import type { Fixture } from '~/utils/engine/core/fixture';
import { isEffectEmpty } from './defaults';
import type { Effect } from './types';

/**
 * Whether a channel is programmed: it plays, has several steps or a step
 * value off its default (no default = 0).
 */
export function isChannelProgrammed(channel: Fixture['channels'][number]): boolean {
  const cfg = channel.chaserConfig;
  return cfg.isPlaying || cfg.stepsCount > 1 || cfg.stepValues.some(v => v !== (channel.defaultValue ?? 0));
}

/** Categories a channel belongs to (same matching as the panel's channel filter). */
function channelCategories(channel: Fixture['channels'][number]): ChannelCategoryKey[] {
  return CHANNEL_CATEGORIES.filter(cat =>
    (cat.id === 'intensity' && channel.role === 'DIMMER')
    || (cat.id === 'color' && channel.role === 'COLOR')
    || cat.types.includes(channel.type),
  ).map(cat => cat.id);
}

/** The programmed categories of `fixtures` (channel values plus motion / texture effects). */
export function programmedCategories(fixtures: readonly Fixture[], effects: readonly Effect[]): Set<ChannelCategoryKey> {
  const out = new Set<ChannelCategoryKey>();
  const ids = new Set(fixtures.map(f => f.id));
  for (const fixture of fixtures) {
    for (const channel of fixture.channels) {
      if (isChannelProgrammed(channel)) for (const cat of channelCategories(channel)) out.add(cat);
    }
  }
  for (const effect of effects) {
    if (!isEffectEmpty(effect) && effect.fixtureIds.some(id => ids.has(id))) out.add(effect.category);
  }
  return out;
}

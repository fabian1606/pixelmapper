/**
 * Which categories the save icon of a Layers section stores together
 * (preset-layers plan §4.2). The model allows several categories per layer
 * of every kind; this is the one place that decides what saving creates.
 *
 * Every kind stores ONE layer with every running category of that kind (a
 * motion on Color and on Dimmer is one move; with Values you build a scene:
 * colour and dimmer together — user decision). Consequence: a values layer
 * with a dimmer part overrides a running dimmer chase when applied. A kind
 * set to `true` below would save one layer per category instead.
 */
import type { EffectLayer } from '~/utils/effects/types';
import type { PresetCategoryType } from '~/utils/engine/preset-types';

/** Kinds whose save icon creates one layer per category. */
export const ONE_LAYER_PER_CATEGORY: Readonly<Record<EffectLayer, boolean>> = {
  steps: false,
  motion: false,
  texture: false,
};

/** Category groups to save as one layer each, in the given order. */
export function layerSaveGroups(kind: EffectLayer, categories: readonly PresetCategoryType[]): PresetCategoryType[][] {
  const unique = [...new Set(categories)];
  if (unique.length === 0) return [];
  return ONE_LAYER_PER_CATEGORY[kind] ? unique.map(c => [c]) : [unique];
}

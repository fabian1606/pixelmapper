/**
 * One icon and one label per layer kind (preset-layers plan L10, UX rule O3):
 * the presets panel (header, lists, programmer rows) and other packages
 * import them from here so a layer always looks the same.
 *
 * Motion and Texture reuse the icons of the effect panel tabs' empty states
 * (`MotionTab` → MoveRight, `TextureTab` → Waves). The Values tab has no icon
 * of its own; a rising column chart stands for "a value per step".
 *
 * The key `'steps'` stays (persisted, synced, binary protocol); only the
 * user-visible label is "Values".
 */
import type { Component } from 'vue';
import { ChartNoAxesColumnIncreasing, MoveRight, Waves } from 'lucide-vue-next';
import type { EffectLayer } from '~/utils/effects/types';

/** Layer kinds in display order (sections of the Layers side). */
export const LAYER_ORDER: readonly EffectLayer[] = ['steps', 'motion', 'texture'];

/** Icon of each layer kind. */
export const LAYER_ICONS: Readonly<Record<EffectLayer, Component>> = {
  steps: ChartNoAxesColumnIncreasing,
  motion: MoveRight,
  texture: Waves,
};

/** User-visible name of each layer kind ("Values" for the `'steps'` key, plan L10). */
export const LAYER_LABELS: Readonly<Record<EffectLayer, string>> = {
  steps: 'Values',
  motion: 'Motion',
  texture: 'Texture',
};

/** Icon of one layer kind. */
export function layerIcon(layer: EffectLayer): Component {
  return LAYER_ICONS[layer];
}

/** Label of one layer kind. */
export function layerLabel(layer: EffectLayer): string {
  return LAYER_LABELS[layer];
}

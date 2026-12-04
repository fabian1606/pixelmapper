/**
 * Small pure helpers over preset rows (`PresetCategory`) for the presets
 * panel: which layer a row belongs to, which layers a preset contains, the
 * category icon and the properties tab a row opens.
 */
import type { Component } from 'vue';
import { Settings } from 'lucide-vue-next';
import type { EffectLayer } from '~/utils/effects/types';
import type { Preset, PresetCategory, PresetCategoryType } from '~/utils/engine/preset-types';
import { CHANNEL_CATEGORIES } from '~/utils/engine/channel-categories';
import { isEffectEmpty } from '~/utils/effects/defaults';
import { isEffectCategory } from '~/components/engine/composables/preset-effects';

// ── Category → properties tab / icon ─────────────────────────────────────────

/** Properties-panel tab (`ChannelCategoryKey`) of each preset row type. */
export const CATEGORY_TYPE_TO_TAB: Readonly<Record<PresetCategoryType, string>> = {
  color: 'color',
  movement: 'position',
  beam: 'beam',
  dimmer: 'intensity',
  other: 'control',
};

/** User-visible name of each preset row type (rows of an expanded layer; same names as layer naming). */
export const CATEGORY_TYPE_LABELS: Readonly<Record<PresetCategoryType, string>> = {
  color: 'Color',
  dimmer: 'Dimmer',
  movement: 'Position',
  beam: 'Beam',
  other: 'Other',
};

/** Icon of a preset row type (the channel category's icon). */
export function getCategoryIcon(type: PresetCategoryType): Component {
  if (type === 'other') return Settings;
  const key = CATEGORY_TYPE_TO_TAB[type];
  return CHANNEL_CATEGORIES.find(c => c.id === key)?.icon ?? Settings;
}

// ── Layers of rows and presets ───────────────────────────────────────────────

/**
 * Layer a row fills: `row.layer` when set (materialized / `source` rows),
 * the effect's layer on effect rows, otherwise `'steps'` (channel values).
 */
export function layerOfRow(row: PresetCategory): EffectLayer {
  if (row.layer) return row.layer;
  if (isEffectCategory(row)) return row.effect!.layer;
  return 'steps';
}

/**
 * True for a "no effect" marker row (a variant removed the base's effect).
 * A steps effect that only carries step gradients is not empty.
 */
export function isRemovedEffectRow(row: PresetCategory): boolean {
  if (!isEffectCategory(row)) return false;
  const effect = row.effect!;
  return isEffectEmpty(effect) && !effect.gradients?.length;
}

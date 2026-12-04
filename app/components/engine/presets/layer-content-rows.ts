/**
 * Rows of an expanded layer: one row per part (category), like the category
 * rows of an expanded preset (`PresetSlotRow`): the category's icon and
 * name, nothing else.
 *
 * Each row carries the first element of its part, which a click selects
 * (step 0 for values). Pure; reads the resolved content only — no
 * materializing. Computed by the expanded entry alone (collapsed accordion
 * content is not mounted).
 */
import type { Component } from 'vue';
import type { EffectLayer } from '~/utils/effects/types';
import type { PresetCategoryType } from '~/utils/engine/preset-types';
import type { LayerContent, LayerEffectPart } from '~/utils/layers/types';
import { CATEGORY_TYPE_LABELS, getCategoryIcon } from './preset-rows';

/** One part (category) of a layer. */
export interface LayerContentRow {
  /** Stable key within the layer. */
  key: string;
  /** Layer kind of the part (the effect panel tab it opens). */
  layer: EffectLayer;
  /** Category of the part (the properties panel category it opens). */
  category: PresetCategoryType;
  /** Category name ("Color", "Dimmer", …). */
  label: string;
  /** Category icon, as on a preset's category row. */
  icon: Component;
  /** Element a click selects: first segment / texture id, '0' for values; null when the part is empty. */
  firstElementId: string | null;
}

/** Elements of an effect part in timeline order (earliest start, top row on a tie). */
function effectItems(part: LayerEffectPart, layer: 'motion' | 'texture'): { id: string; kind: string }[] {
  const items: { id: string; kind: string; start: number; row: number }[] = layer === 'motion'
    ? part.effect.motion.items
    : part.effect.texture.items;
  return [...items].sort((a, b) => a.start - b.start || a.row - b.row);
}

/** Rows of a (resolved) layer: one per part; empty without content. */
export function layerContentRows(content: LayerContent | undefined): LayerContentRow[] {
  if (!content) return [];
  if (content.layer === 'steps') {
    return content.parts.map(part => ({
      key: part.category,
      layer: 'steps' as const,
      category: part.category,
      label: CATEGORY_TYPE_LABELS[part.category],
      icon: getCategoryIcon(part.category),
      firstElementId: part.values.steps.length > 0 ? '0' : null,
    }));
  }
  const layer = content.layer;
  return content.parts.map((part) => {
    const items = effectItems(part, layer);
    return {
      key: part.category,
      layer,
      category: part.category,
      label: CATEGORY_TYPE_LABELS[part.category],
      icon: getCategoryIcon(part.category),
      firstElementId: items[0]?.id ?? null,
    };
  });
}

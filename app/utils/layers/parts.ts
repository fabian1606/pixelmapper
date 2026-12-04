/**
 * Parts of a layer's content (one part per channel category, preset-layers
 * plan §2.2): normalizing the old single-category shape and replacing parts.
 * Pure.
 */
import type { PresetCategoryType } from '~/utils/engine/preset-types';
import type { LayerContent, LayerPart } from './types';

/** Plain object check. */
function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * `content` in the parts shape: the content itself when it already has
 * `parts`; the old single-category shape (`{ layer, category, values |
 * effect }`) as one part; undefined for anything else. Read boundary only
 * (`resolve.ts`): the old shape is never written.
 */
export function normalizeLayerContent(content: unknown): LayerContent | undefined {
  if (!isObject(content)) return undefined;
  const layer = content.layer;
  if (layer !== 'steps' && layer !== 'motion' && layer !== 'texture') return undefined;
  if (Array.isArray(content.parts)) return content as unknown as LayerContent;
  const category = content.category as PresetCategoryType | undefined;
  if (typeof category !== 'string') return undefined;
  if (layer === 'steps') {
    if (!isObject(content.values)) return undefined;
    return { layer, parts: [{ category, values: content.values as never }] };
  }
  if (!isObject(content.effect)) return undefined;
  return { layer, parts: [{ category, effect: content.effect as never }] };
}

/** True when `content` is already in the parts shape (no normalization needed). */
export function isPartsContent(content: unknown): boolean {
  return isObject(content) && Array.isArray(content.parts);
}

/** The part of `category`, or undefined. */
export function layerPartOf(content: LayerContent, category: PresetCategoryType): LayerPart | undefined {
  return (content.parts as LayerPart[]).find(p => p.category === category);
}

/**
 * `current` with the parts of `next` replacing the parts of the same
 * category; parts `next` lacks stay, new categories are appended. Used when
 * only some categories of a layer are re-captured (change bar "Update",
 * overwrite of a multi-category layer). `next` must be the same kind.
 */
export function mergeLayerParts(current: LayerContent, next: LayerContent): LayerContent {
  if (current.layer !== next.layer) return next;
  const replaced = new Map((next.parts as LayerPart[]).map(p => [p.category, p] as const));
  const parts: LayerPart[] = (current.parts as LayerPart[]).map(p => replaced.get(p.category) ?? p);
  const have = new Set(parts.map(p => p.category));
  for (const p of next.parts as LayerPart[]) if (!have.has(p.category)) parts.push(p);
  return { layer: current.layer, parts } as LayerContent;
}

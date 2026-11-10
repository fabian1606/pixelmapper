/**
 * Element blend modes (motion segments and textures).
 *
 * Elements in different timeline rows run at the same time and stack like
 * layers: the top row lies on top, the engine composites bottom → top
 * (`rs-engine/core/src/blend.rs`). Each element blends its value onto the
 * result of the rows below it. Motion starts from 0 (no light), textures
 * from 1 (no change); the defaults (`add` / `multiply`) reproduce rules 24
 * and 26. Pure helpers shared by the panel, the encoder and the edits.
 */
import { rowOf, spansOverlap } from './element-rows';
import type { ElementBlend, MotionSegment, Texture } from './types';

/** Layers whose elements carry a blend mode. */
export type BlendLayer = 'motion' | 'texture';

/** Default blend per layer (the behaviour before blend modes). */
export const DEFAULT_ELEMENT_BLEND: Record<BlendLayer, ElementBlend> = {
  motion: 'add',
  texture: 'multiply',
};

/** Wire ids of packet 0x17 v6 (`ElementBlend::from_id`). */
export const ELEMENT_BLEND_ID: Record<ElementBlend, number> = {
  add: 0, multiply: 1, subtract: 2, max: 3, min: 4, override: 5,
};

/** One choice of the Blend dropdown. */
export interface ElementBlendOption {
  value: ElementBlend;
  label: string;
  /** Short explanation (tooltip). */
  description: string;
}

/**
 * Choices per layer, default first. Motion: Intersect and Subtract mask
 * every concurrent segment whatever its row (order independent); Add and
 * Union combine the content. Textures are gains (1 = unchanged), so Add and
 * Subtract make no sense there.
 */
export const ELEMENT_BLEND_OPTIONS: Record<BlendLayer, readonly ElementBlendOption[]> = {
  motion: [
    { value: 'add', label: 'Add', description: 'Adds its light to the other segments.' },
    { value: 'max', label: 'Union', description: 'Lit where any segment is lit, without getting brighter.' },
    { value: 'multiply', label: 'Intersect', description: 'The other segments only show where this one is lit.' },
    { value: 'subtract', label: 'Subtract', description: 'The other segments go dark where this one is lit.' },
  ],
  texture: [
    { value: 'multiply', label: 'Multiply', description: 'Both textures dim the value.' },
    { value: 'max', label: 'Brighten', description: 'Only dims where the rows below dim too.' },
    { value: 'min', label: 'Darken', description: 'The stronger dimming wins.' },
    { value: 'override', label: 'Override', description: 'Replaces the textures below while it runs.' },
  ],
};

/** Effective blend of an element (absent or not offered in the layer = default). */
export function elementBlend(layer: BlendLayer, el: Pick<MotionSegment | Texture, 'blend'>): ElementBlend {
  const b = el.blend;
  return b && ELEMENT_BLEND_OPTIONS[layer].some(o => o.value === b) ? b : DEFAULT_ELEMENT_BLEND[layer];
}

/**
 * True when another element in a different row overlaps `el` in time: the
 * two run at the same time and stack, so the panel offers the blend mode
 * (it acts on the rows below `el`).
 */
export function overlapsOtherRow(
  items: readonly { id: string; start: number; end: number; row?: number }[],
  el: { id: string; start: number; end: number; row?: number },
): boolean {
  const row = rowOf(el);
  return items.some(it => it.id !== el.id && rowOf(it) !== row && spansOverlap(it, el));
}

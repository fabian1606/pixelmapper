/**
 * Layer variants (preset-layers plan §2.1): building a variant and writing
 * new content into a layer or variant. Pure.
 *
 * A variant stores only a merge patch against its base's resolved content
 * (`content-patch.ts`); like preset variants, its `basePresetId` is always
 * the root layer (a variant of a variant is created under the root).
 */
import type { Preset } from '~/utils/engine/preset-types';
import { isLayerPatchVariant, layerContentPatch, resolvedPresetMap } from './resolve';
import type { LayerContent } from './types';

/** Variants of the layer `baseId`, in list order. */
export function layerVariantsOf(baseId: string, allPresets: readonly Preset[]): Preset[] {
  return allPresets.filter(p => !!p.layer && p.basePresetId === baseId);
}

/** Arguments of `buildLayerVariant`. */
export interface LayerVariantArgs {
  /** The layer the variant is made from (a variant: its root is used). */
  base: Preset;
  /** Full content the variant should have. */
  content: LayerContent;
  allPresets: readonly Preset[];
  id: string;
  name: string;
  createdAt: string;
}

/**
 * New layer variant of `base` whose resolved content is `content`. Null
 * when the root is unknown, no layer, or has no resolvable content, or when
 * `content` is another kind (a variant keeps its base's kind; its parts are
 * matched to the base's by category).
 */
export function buildLayerVariant(args: LayerVariantArgs): Preset | null {
  const { base, content, allPresets } = args;
  const rootId = base.layer && base.basePresetId ? base.basePresetId : base.id;
  const resolved = resolvedPresetMap(allPresets);
  const root = resolved.get(rootId);
  if (!root?.layer || !root.content) return null;
  if (root.layer !== content.layer) return null;
  return {
    id: args.id,
    name: args.name,
    createdAt: args.createdAt,
    categories: [],
    layer: root.layer,
    basePresetId: rootId,
    contentPatch: layerContentPatch(root.content, content),
  };
}

/**
 * `raw` (a stored layer or variant) with its content replaced by `content`.
 * A patch variant gets a new patch against its base (a base edit later
 * still carries over); a variant whose base cannot be resolved any more
 * stores the full content instead. A base layer gets `content`; its
 * variants keep their patches and follow.
 */
export function writeLayerContent(raw: Preset, content: LayerContent, allPresets: readonly Preset[]): Preset {
  if (isLayerPatchVariant(raw)) {
    const base = resolvedPresetMap(allPresets).get(raw.basePresetId!);
    if (base && base.layer === raw.layer && base.content) {
      const { content: _own, ...rest } = raw;
      return { ...rest, contentPatch: layerContentPatch(base.content, content) };
    }
    const { contentPatch: _patch, ...rest } = raw;
    return { ...rest, content };
  }
  return { ...raw, content };
}

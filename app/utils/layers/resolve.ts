/**
 * Resolving layer variants (preset-layers plan §2.1, layer variants).
 *
 * A layer variant is a `Preset` with `layer` and `basePresetId` set and a
 * `contentPatch` instead of `content`. Every reader of a layer's content
 * goes through this module: it returns the preset with its full `content`,
 * for base layers and variants alike.
 *
 * - Base layers, ordinary presets and legacy variants that carry their own
 *   `content` resolve to themselves (same object).
 * - A patch variant resolves to a copy with `content` = base content with
 *   the patch applied (`content-patch.ts`) and without `contentPatch`.
 * - A layer whose `content` still has the old single-category shape
 *   resolves to a copy with that content as one part (`parts.ts`).
 * - A variant whose base is missing, is no layer, has another kind, or is
 *   part of a cycle resolves to a copy without `content`: `layerSlotOf`
 *   gives null and `materializeLayer` nothing, so it is harmless.
 *
 * Performance (plan §10): one pass per presets array identity, cached in a
 * WeakMap (every preset edit replaces the array, like `_resolveCache` in
 * `preset-resolve.ts`); later calls are one map lookup. Without patch
 * variants the resolved list is the input array itself, so caches keyed on
 * that array identity downstream keep hitting.
 */
import type { Preset } from '~/utils/engine/preset-types';
import { applyMergePatch, createMergePatch } from './content-patch';
import { isPartsContent, normalizeLayerContent } from './parts';
import type { LayerContent } from './types';

/** Resolved view of one presets array. */
interface Resolved {
  /** id → resolved preset (variants merged, everything else itself). */
  map: ReadonlyMap<string, Preset>;
  /** The array with every patch variant replaced by its resolved copy (the input itself when there are none). */
  list: readonly Preset[];
  /** id → raw preset of the array (to tell whether a given object is the cached one). */
  raw: ReadonlyMap<string, Preset>;
}

/** presets array → resolved view. */
const _cache = new WeakMap<readonly Preset[], Resolved>();

/** True for a layer variant that stores a patch (it has no content of its own). */
export function isLayerPatchVariant(p: Preset): boolean {
  return !!p.layer && !!p.basePresetId && p.contentPatch !== undefined;
}

/** True when reading `p` needs more than `p` itself (patch variant or old content shape). */
function needsResolving(p: Preset): boolean {
  return isLayerPatchVariant(p) || (!!p.layer && p.content !== undefined && !isPartsContent(p.content));
}

/** `p` without `contentPatch`, with `content` set (or absent when undefined). */
function withContent(p: Preset, content: LayerContent | undefined): Preset {
  const { contentPatch: _patch, content: _own, ...rest } = p;
  return content ? { ...rest, content } : rest;
}

/** Full content of `p` (null when it cannot be resolved), following patch variants. */
function contentOf(p: Preset, byId: ReadonlyMap<string, Preset>, seen: Set<string>): LayerContent | null {
  if (!isLayerPatchVariant(p)) return p.layer ? normalizeLayerContent(p.content) ?? null : null;
  if (seen.has(p.id)) return null; // cycle
  seen.add(p.id);
  const base = byId.get(p.basePresetId!);
  if (!base || base.layer !== p.layer) return null;
  const baseContent = contentOf(base, byId, seen);
  if (!baseContent) return null;
  return applyMergePatch(baseContent, p.contentPatch) as LayerContent;
}

/** Resolved copy of one patch variant against the raw presets by id. */
function resolveVariant(p: Preset, byId: ReadonlyMap<string, Preset>): Preset {
  return withContent(p, contentOf(p, byId, new Set()) ?? undefined);
}

/** Builds (once per array) the resolved view. */
function resolvedView(allPresets: readonly Preset[]): Resolved {
  const cached = _cache.get(allPresets);
  if (cached) return cached;
  const byId = new Map<string, Preset>();
  let variants = false;
  for (const p of allPresets) {
    byId.set(p.id, p);
    if (needsResolving(p)) variants = true;
  }
  let view: Resolved;
  if (!variants) {
    view = { map: byId, list: allPresets, raw: byId };
  } else {
    const map = new Map<string, Preset>();
    const list = allPresets.map((p) => {
      const r = needsResolving(p) ? resolveVariant(p, byId) : p;
      map.set(p.id, r);
      return r;
    });
    view = { map, list, raw: byId };
  }
  _cache.set(allPresets, view);
  return view;
}

// ── Public API ───────────────────────────────────────────────────────────────

/** id → preset with layer content resolved (memoized per array). Do not mutate. */
export function resolvedPresetMap(allPresets: readonly Preset[]): ReadonlyMap<string, Preset> {
  return resolvedView(allPresets).map;
}

/**
 * `allPresets` with every layer variant resolved, same order (memoized per
 * array; the input array itself when there is no patch variant).
 */
export function resolvedPresetList(allPresets: readonly Preset[]): readonly Preset[] {
  return resolvedView(allPresets).list;
}

/**
 * `preset` with its layer content resolved. A preset that is not in
 * `allPresets` (e.g. not saved yet) is resolved against it uncached.
 */
export function resolveLayerPreset(preset: Preset, allPresets: readonly Preset[]): Preset {
  if (!needsResolving(preset)) return preset;
  const view = resolvedView(allPresets);
  // The cached copy belongs to this object only when the array holds it.
  if (view.raw.get(preset.id) === preset) return view.map.get(preset.id)!;
  return resolveVariant(preset, view.raw);
}

/** The resolved preset of `id`, or undefined. */
export function resolvedPresetById(id: string, allPresets: readonly Preset[]): Preset | undefined {
  return resolvedView(allPresets).map.get(id);
}

/** Full content of a layer preset or variant (undefined for presets and unresolvable variants). */
export function layerContentOf(preset: Preset, allPresets: readonly Preset[]): LayerContent | undefined {
  return resolveLayerPreset(preset, allPresets).content;
}

/** Merge patch of a variant whose full content is `content`, against the base's resolved content. */
export function layerContentPatch(baseContent: LayerContent, content: LayerContent): unknown {
  return createMergePatch(baseContent, content) ?? {};
}

/** Applies a variant patch to base content (exported for tests and the sync adapter). */
export function applyLayerContentPatch(baseContent: LayerContent, patch: unknown): LayerContent {
  return applyMergePatch(baseContent, patch) as LayerContent;
}

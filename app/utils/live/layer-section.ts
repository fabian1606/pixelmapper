import type { Preset, PresetCategoryType } from '~/utils/engine/preset-types';
import type { EffectLayer } from '~/utils/effects/types';
import { fillsSlot } from '~/utils/layers/slots';
import { resolvedPresetList } from '~/utils/layers/resolve';
import type { LayerSlot } from '~/utils/layers/types';
import type { ResolvedSlot, SectionResolveContext } from './sections';
import type { LayerSectionSlot } from './types';

/**
 * Section source `layers` (preset-layers plan §6): the layer presets of one
 * slot (layer kind × category), led by a "Preset" slot that clears the
 * slot's assignments so its content comes from the active preset again.
 */

/** UI names of the layer kinds (plan L10: "Values" for `steps`). */
export const LAYER_KIND_LABELS: Record<EffectLayer, string> = {
  steps: 'Values',
  motion: 'Motion',
  texture: 'Texture',
};

/** UI names of the preset categories. */
export const LAYER_CATEGORY_LABELS: Record<PresetCategoryType, string> = {
  color: 'Color',
  dimmer: 'Dimmer',
  movement: 'Movement',
  beam: 'Beam',
  other: 'Other',
};

/** Label of the `all` category choice. */
export const ALL_CATEGORIES_LABEL = 'All';

/** Slot a new 'layers' section starts with: every layer of the kind. */
export const DEFAULT_LAYER_SLOT: LayerSectionSlot = { layer: 'steps', category: 'all' };

/** "Values · Color", "Motion · All" etc. */
export function layerSlotLabel(slot: LayerSectionSlot): string {
  const category = slot.category === 'all' ? ALL_CATEGORIES_LABEL : LAYER_CATEGORY_LABELS[slot.category];
  return `${LAYER_KIND_LABELS[slot.layer]} · ${category}`;
}

/** The concrete slots a section slot stands for (`all` = every category of the kind). */
export function sectionLayerSlots(slot: LayerSectionSlot): LayerSlot[] {
  if (slot.category !== 'all') return [{ layer: slot.layer, category: slot.category }];
  return (Object.keys(LAYER_CATEGORY_LABELS) as PresetCategoryType[]).map(category => ({ layer: slot.layer, category }));
}

/** Whether a (resolved) layer preset belongs in a section with this slot. */
function inSection(p: Preset, slot: LayerSectionSlot): boolean {
  if (slot.category === 'all') return p.layer === slot.layer && (p.content?.parts.length ?? 0) > 0;
  return fillsSlot(p, { layer: slot.layer, category: slot.category });
}

/** Placeholder behind the "Preset" slot while no preset is active (only its name / color are read). */
const NO_PRESET: Preset = { id: '', name: 'Preset', createdAt: '', categories: [] };

/**
 * Base layers of a section slot (a part for its category, or any part for
 * `all`), in preset-list order. Variants are left out: they are listed by
 * a 'layer-variants' section, like preset variants.
 */
export function layerPresetsOfSlot(presets: readonly Preset[], slot: LayerSectionSlot): Preset[] {
  return resolvedPresetList(presets).filter(p => !p.basePresetId && inSection(p, slot));
}

/**
 * Base layers of a section slot, each followed by its variants (resolved,
 * `resolve.ts`). Variants whose base is gone are left out (they resolve to
 * nothing).
 */
export function layerPresetsWithVariantsOfSlot(presets: readonly Preset[], slot: LayerSectionSlot): Preset[] {
  const resolved = resolvedPresetList(presets);
  const out: Preset[] = [];
  for (const p of resolved) {
    if (p.basePresetId || !inSection(p, slot)) continue;
    out.push(p);
    for (const v of resolved) if (v.basePresetId === p.id && v.layer && inSection(v, slot)) out.push(v);
  }
  return out;
}

/**
 * Slots of a 'layer-variants' section: every layer of the section's slot
 * that is active right now, as its base layer followed by its variants
 * (the counterpart of 'preset-variants'). The base stays listed while one
 * of its variants is active, so the buttons do not move on a press. Empty
 * while no layer of the slot is active.
 */
export function resolveLayerVariantSlots(ctx: SectionResolveContext): ResolvedSlot[] {
  const active = ctx.activeLayerIds;
  if (!active || active.size === 0) return [];
  // Root layers of the active ones (a variant's `basePresetId` is always its root).
  const byId = new Map(ctx.savedPresets.map(p => [p.id, p]));
  const activeRoots = new Set<string>();
  for (const id of active) {
    const p = byId.get(id);
    if (p?.layer) activeRoots.add(p.basePresetId ?? p.id);
  }
  if (activeRoots.size === 0) return [];
  const slot = ctx.layerSlot ?? DEFAULT_LAYER_SLOT;
  return layerPresetsWithVariantsOfSlot(ctx.savedPresets, slot)
    .filter(p => activeRoots.has(p.basePresetId ?? p.id))
    .map(preset => ({ preset }));
}

/** The layers a 'layers' section lists: every base layer of the slot, or the picked ones in their order. */
function listedLayers(ctx: SectionResolveContext, slot: LayerSectionSlot): Preset[] {
  if (ctx.pick !== 'choose') return layerPresetsOfSlot(ctx.savedPresets, slot);
  // Picked layers (resolved, so variants carry their content); ids that are gone or no layer are dropped.
  const byId = new Map(resolvedPresetList(ctx.savedPresets).map(p => [p.id, p]));
  const out: Preset[] = [];
  for (const id of ctx.selectedLayerIds ?? []) {
    const p = byId.get(id);
    if (p?.layer) out.push(p);
  }
  return out;
}

/**
 * Slots of a 'layers' section: "Preset" first (clears the slot), then every
 * base layer of the section's slot (no variants), or with `pick: 'choose'`
 * the layers the user picked. A section without a slot lists the
 * default one.
 */
export function resolveLayerSlots(ctx: SectionResolveContext): ResolvedSlot[] {
  const slot = ctx.layerSlot ?? DEFAULT_LAYER_SLOT;
  const active = ctx.selectedPresetId ? ctx.savedPresets.find(p => p.id === ctx.selectedPresetId) : undefined;
  const first: ResolvedSlot = { preset: active ?? NO_PRESET, label: 'Preset', clearsLayerSlot: slot };
  return [first, ...listedLayers(ctx, slot).map(preset => ({ preset }))];
}

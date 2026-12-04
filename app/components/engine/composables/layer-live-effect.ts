/**
 * The live effect of an active layer (preset-layers plan, "click a content
 * row of a layer"): which effect in the engine's effect list the layer's
 * assignment produced, on which fixtures, and the ids of its elements
 * there. The UI uses it to select the fixtures, open the properties panel
 * on the layer's category / tab and select an element, so the canvas shows
 * its handles — without recomputing materialized ids itself.
 *
 * Ids follow `materializeLayer` (`layer-ids.ts`): the effect id is derived
 * from (layer id, kind, effect category, target set), element ids are
 * prefixed with the effect id. Reads only the assignment and the resolved
 * layer; no materializing (click path, never per frame).
 */
import type { Fixture } from '~/utils/engine/core/fixture';
import type { ChannelCategoryKey } from '~/utils/engine/channel-categories';
import type { Preset, PresetCategoryType } from '~/utils/engine/preset-types';
import type { LayerAssignment, LayerFixtureId, LayerPart, LayerSlot } from '~/utils/layers/types';
import { gradientEffectCategory } from '~/utils/layers/category-channels';
import { materializedEffectId, materializedElementId } from '~/utils/layers/layer-ids';
import { materializedTargetIds } from '~/utils/layers/materialize';
import { resolvedPresetMap } from '~/utils/layers/resolve';
import { CATEGORY_TYPE_TO_TAB } from '~/components/engine/presets/preset-rows';
import { useEngineStore } from '~/stores/engine-store';

/** The live effect of one part (category) of an active layer. */
export interface LayerLiveEffect {
  presetId: string;
  slot: LayerSlot;
  /** Properties-panel category (the effect's category; for values the row type's tab). */
  category: ChannelCategoryKey;
  /** Fixtures the layer is materialized on (assigned, existing, with the category). */
  fixtureIds: LayerFixtureId[];
  /** Id of the materialized effect; null for a values layer without gradients (no effect row). */
  effectId: string | null;
}

/** Live effect of one part of `layer` on its qualifying assigned fixtures; null when none qualifies. */
function partLiveEffect(layer: Preset, part: LayerPart, assigned: readonly LayerFixtureId[], fixtures: readonly Fixture[]): LayerLiveEffect | null {
  const fixtureIds = materializedTargetIds(fixtures, assigned, part.category);
  if (fixtureIds.length === 0) return null;
  const slot: LayerSlot = { layer: layer.layer!, category: part.category };
  if ('effect' in part) {
    const category = part.effect.category;
    return { presetId: layer.id, slot, category, fixtureIds, effectId: materializedEffectId(layer.id, slot.layer, category, fixtureIds) };
  }
  const gradients = part.values.gradients ?? [];
  if (gradients.length === 0) {
    const category = CATEGORY_TYPE_TO_TAB[part.category] as ChannelCategoryKey;
    return { presetId: layer.id, slot, category, fixtureIds, effectId: null };
  }
  const category = gradientEffectCategory(part.category, gradients);
  return { presetId: layer.id, slot, category, fixtureIds, effectId: materializedEffectId(layer.id, 'steps', category, fixtureIds) };
}

/**
 * Live effects of `layer` (resolved) assigned to `assigned`, one per part
 * that has a qualifying fixture, in part order. Pure.
 */
export function layerLiveEffects(layer: Preset, assigned: readonly LayerFixtureId[], fixtures: readonly Fixture[]): LayerLiveEffect[] {
  const content = layer.content;
  if (!layer.layer || !content || !Array.isArray(content.parts)) return [];
  const out: LayerLiveEffect[] = [];
  for (const part of content.parts as LayerPart[]) {
    const live = partLiveEffect(layer, part, assigned, fixtures);
    if (live) out.push(live);
  }
  return out;
}

/** Id of a content element (segment / texture id of the layer) inside its live effect. */
export function liveElementId(live: LayerLiveEffect, elementId: string): string {
  return live.effectId ? materializedElementId(live.effectId, elementId) : elementId;
}

/** Fixtures assigned to `presetId` (union over its assignments, in order). */
export function assignedFixtureIds(assignments: readonly LayerAssignment[], presetId: string): LayerFixtureId[] {
  const out: LayerFixtureId[] = [];
  const seen = new Set<string>();
  for (const a of assignments) {
    if (a.presetId !== presetId) continue;
    for (const id of a.fixtureIds) {
      if (seen.has(String(id))) continue;
      seen.add(String(id));
      out.push(id);
    }
  }
  return out;
}

/**
 * Live effect of the part `category` (default: the first live part) of the
 * active layer `presetId`, from the engine store; null while not assigned.
 */
export function activeLayerLiveEffect(presetId: string, category?: PresetCategoryType): LayerLiveEffect | null {
  const engineStore = useEngineStore();
  const layer = resolvedPresetMap(engineStore.savedPresets).get(presetId);
  if (!layer) return null;
  const assigned = assignedFixtureIds(engineStore.activeLayers, presetId);
  if (assigned.length === 0) return null;
  const lives = layerLiveEffects(layer, assigned, engineStore.flatFixtures);
  return (category ? lives.find(l => l.slot.category === category) : lives[0]) ?? null;
}

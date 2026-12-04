/**
 * Layer content → ordinary preset rows for a target fixture set
 * (preset-layers plan §3.2). Every row carries `layer`, so it claims only
 * its slot (plan L6). Each part (category) of the content is materialized
 * on its own: a target fixture without a part's category skips only that
 * part.
 *
 * - Values: channel rows (`materialize-values.ts`) plus, with gradients,
 *   one `steps` effect row whose gradients are mapped onto the target's
 *   bounding box and cover the target fixtures; the channel rows then hold
 *   the gradient baked in (`materialize-gradients.ts`).
 * - Motion / texture: one effect row, the effect mapped onto the target's
 *   bounding box. As in every preset effect row, the snapshot's
 *   `fixtureIds` stay empty (the row owns the targets).
 *
 * Effect ids are derived from (layer preset id, slot, target set)
 * (`layer-ids.ts`), so re-applying does not churn the effect list. The
 * targets are filtered to fixtures that exist and have a channel of the
 * layer's category; with none left the result is empty.
 */
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Preset, PresetCategory, PresetCategoryType } from '~/utils/engine/preset-types';
import { cloneEffect, createEffect } from '~/utils/effects/defaults';
import type { Effect, StepGradient } from '~/utils/effects/types';
import { fixtureHasCategory, fixtureIndex, gradientEffectCategory, idKey } from './category-channels';
import { createFrameResolver, mapEffect, mapGradient } from './frame';
import { materializedEffectId, materializedElementId } from './layer-ids';
import { materializeValues } from './materialize-values';
import { bakeLayerGradients } from './materialize-gradients';
import type { LayerFixtureId, LayerPart, LayerValues } from './types';

/** Existing target fixtures with the category, in `fixtureIds` order (duplicates dropped). */
function targetFixtures(
  fixtures: readonly Fixture[],
  fixtureIds: readonly LayerFixtureId[],
  category: PresetCategoryType,
): Fixture[] {
  const byId = fixtureIndex(fixtures);
  const seen = new Set<string>();
  const out: Fixture[] = [];
  for (const id of fixtureIds) {
    const k = idKey(id);
    const f = byId.get(k);
    if (!f || seen.has(k) || !fixtureHasCategory(f, category)) continue;
    seen.add(k);
    out.push(f);
  }
  return out;
}

/**
 * Ids of the fixtures one part (`category`) of a layer is materialized on
 * for `fixtureIds`: existing fixtures with the category, in `fixtureIds`
 * order (the set its effect ids are derived from).
 */
export function materializedTargetIds(fixtures: readonly Fixture[], fixtureIds: readonly LayerFixtureId[], category: PresetCategoryType): LayerFixtureId[] {
  return targetFixtures(fixtures, fixtureIds, category).map(f => f.id);
}

/** The `steps` effect row of a values layer's gradients, in world coordinates. */
function gradientRow(layer: Preset, category: PresetCategoryType, values: LayerValues, targets: readonly Fixture[], ids: LayerFixtureId[]): PresetCategory {
  const effectCategory = gradientEffectCategory(category, values.gradients!);
  const frames = createFrameResolver(targets);
  const effect = createEffect(effectCategory, 'steps', [], materializedEffectId(layer.id, 'steps', effectCategory, ids));
  effect.gradients = values.gradients!.map((g) => {
    const out: StepGradient = {
      stepIndex: g.stepIndex,
      from: { ...g.from },
      to: { ...g.to },
      stops: g.stops.map(s => ({ pos: s.pos, values: { ...s.values } })),
      fixtureIds: [...ids],
    };
    if (g.view) out.view = g.view;
    mapGradient(out, frames, 'from-frame');
    return out;
  });
  return { type: category, label: layer.name, fixtureIds: [...ids], channels: [], effect, layer: 'steps' };
}

/** The effect row of a motion / texture layer, in world coordinates. */
function effectRow(layer: Preset, category: PresetCategoryType, source: Effect, targets: readonly Fixture[], ids: LayerFixtureId[]): PresetCategory {
  const effect = cloneEffect(source);
  effect.id = materializedEffectId(layer.id, effect.layer, effect.category, ids);
  effect.fixtureIds = [];
  for (const s of effect.motion.items) s.id = materializedElementId(effect.id, s.id);
  for (const t of effect.texture.items) t.id = materializedElementId(effect.id, t.id);
  mapEffect(effect, createFrameResolver(targets), 'from-frame');
  return { type: category, label: layer.name, fixtureIds: [...ids], channels: [], effect, layer: effect.layer };
}

/** Rows of one part of a layer on `fixtureIds`. */
function materializePart(layer: Preset, part: LayerPart, fixtures: readonly Fixture[], fixtureIds: readonly LayerFixtureId[]): PresetCategory[] {
  const targets = targetFixtures(fixtures, fixtureIds, part.category);
  if (targets.length === 0) return [];
  const ids = targets.map(f => f.id);
  if ('values' in part) {
    const rows = materializeValues(part.values, part.category, targets, layer.name);
    if (!part.values.gradients?.length) return rows;
    // The channel rows carry the gradient baked in, as the live channels
    // will once the engine bakes the gradient row (see `materialize-gradients.ts`).
    const gradients = gradientRow(layer, part.category, part.values, targets, ids);
    return [...bakeLayerGradients(rows, gradients.effect!, targets), gradients];
  }
  return [effectRow(layer, part.category, part.effect, targets, ids)];
}

/**
 * Rows of the layer preset `layer` on `fixtureIds` (plan §10 A), part by
 * part. Pass the resolved preset (`resolve.ts`). Empty for an ordinary
 * preset, a layer without content or a target without any of the layer's
 * categories.
 */
export function materializeLayer(layer: Preset, fixtures: readonly Fixture[], fixtureIds: readonly LayerFixtureId[]): PresetCategory[] {
  const content = layer.content;
  if (!layer.layer || !content || !Array.isArray(content.parts)) return [];
  const rows: PresetCategory[] = [];
  for (const part of content.parts as LayerPart[]) rows.push(...materializePart(layer, part, fixtures, fixtureIds));
  return rows;
}

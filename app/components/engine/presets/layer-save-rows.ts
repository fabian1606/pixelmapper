/**
 * Pure row helpers of the Layers side's save icon (`use-layer-save.ts`):
 * unsaved rows per kind (selection-restricted), rows by category, and which
 * kinds the running preset supplies itself. No stores; one pass each.
 */
import type { EffectLayer } from '~/utils/effects/types';
import type { Preset, PresetCategory, PresetCategoryType } from '~/utils/engine/preset-types';
import type { LayerFixtureId } from '~/utils/layers/types';
import { isRemovedEffectRow, layerOfRow } from './preset-rows';

/** Empty per-layer row lists. */
function emptyByLayer(): Record<EffectLayer, PresetCategory[]> {
  return { steps: [], motion: [], texture: [] };
}

/**
 * Unsaved rows per layer, restricted to the selection when there is one
 * (rows narrowed to their selected fixtures; rows without any are dropped).
 * "No effect" marker rows carry nothing to save and are skipped.
 */
export function groupUnsavedByLayer(
  rows: readonly PresetCategory[],
  selected: ReadonlySet<LayerFixtureId>,
): Record<EffectLayer, PresetCategory[]> {
  const out = emptyByLayer();
  for (const row of rows) {
    if (isRemovedEffectRow(row)) continue;
    let target = row;
    if (selected.size > 0) {
      const ids = row.fixtureIds.filter(id => selected.has(id));
      if (ids.length === 0) continue;
      if (ids.length !== row.fixtureIds.length) target = { ...row, fixtureIds: ids };
    }
    out[layerOfRow(row)].push(target);
  }
  return out;
}

/** Rows grouped by category (one layer per category, plan §9.1), in first-seen order. */
export function byCategory(rows: readonly PresetCategory[]): Map<PresetCategoryType, PresetCategory[]> {
  const map = new Map<PresetCategoryType, PresetCategory[]>();
  for (const row of rows) {
    const list = map.get(row.type);
    if (list) list.push(row);
    else map.set(row.type, [row]);
  }
  return map;
}

/**
 * Default "is this composite row supplied by a layer" test: every row that
 * carries `layer`. Too coarse for a row that was unlinked from its layer
 * (`detachSlot` keeps `layer` on the inline copy so it still claims only its
 * own layer); the panel passes a test that asks the slot-source index.
 */
export function rowCarriesLayer(row: PresetCategory): boolean {
  return !!row.layer;
}

/**
 * Kinds the composite runs that do not come from a layer: a preset's own
 * rows (also inline copies left by "Unlink"), channel rows as values, effect
 * rows as their effect's layer; "no effect" markers are skipped. One pass;
 * `fromLayer` decides whether a row is supplied by a layer.
 */
export function runningOwnLayers(
  composite: Preset | null,
  fromLayer: (row: PresetCategory) => boolean = rowCarriesLayer,
): Record<EffectLayer, boolean> {
  const out: Record<EffectLayer, boolean> = { steps: false, motion: false, texture: false };
  for (const row of composite?.categories ?? []) {
    if (isRemovedEffectRow(row) || fromLayer(row)) continue;
    out[layerOfRow(row)] = true;
  }
  return out;
}

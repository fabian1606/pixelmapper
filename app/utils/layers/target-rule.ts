/**
 * Target rule L4 (preset-layers plan §2.3): where a layer goes when it is
 * applied without explicit fixtures. Pure.
 */
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Preset } from '~/utils/engine/preset-types';
import { fixtureHasCategory, idKey } from './category-channels';
import { layerCategoriesOf } from './slots';
import type { LayerFixtureId } from './types';

// ── Target rule ──────────────────────────────────────────────────────────────

/** Arguments of `resolveLayerTarget`. */
export interface LayerTargetArgs {
  layer: Preset;
  selectedIds: ReadonlySet<LayerFixtureId>;
  activePreset: Preset | null;
  fixtures: readonly Fixture[];
}

/** True when `set` holds `id` as number or string. */
function hasId(set: ReadonlySet<LayerFixtureId>, id: LayerFixtureId): boolean {
  return set.has(id) || set.has(idKey(id));
}

/**
 * Target rule L4, in fixture-list order and filtered to fixtures that have
 * a channel of any of the layer's categories (pass the resolved layer):
 * 1. the selection, when it holds at least one fixture with the category
 *    (a selection without one falls through, so a layer button never
 *    silently does nothing);
 * 2. else the fixtures of the active preset (all its rows), when that
 *    leaves at least one fixture;
 * 3. else every fixture with the category.
 */
export function resolveLayerTarget(args: LayerTargetArgs): LayerFixtureId[] {
  const { layer, selectedIds, activePreset, fixtures } = args;
  const categories = layerCategoriesOf(layer);
  if (categories.length === 0) return [];
  // A fixture qualifies when it has any of the layer's categories.
  const qualifies = (f: Fixture) => categories.some(c => fixtureHasCategory(f, c));
  const pick = (keep: (f: Fixture) => boolean): LayerFixtureId[] => {
    const out: LayerFixtureId[] = [];
    for (const f of fixtures) if (keep(f) && qualifies(f)) out.push(f.id);
    return out;
  };

  if (selectedIds.size > 0) {
    const fromSelection = pick(f => hasId(selectedIds, f.id));
    if (fromSelection.length > 0) return fromSelection;
  }

  if (activePreset && activePreset.categories.length > 0) {
    const inPreset = new Set<string>();
    for (const row of activePreset.categories) for (const id of row.fixtureIds) inPreset.add(idKey(id));
    const fromPreset = pick(f => inPreset.has(idKey(f.id)));
    if (fromPreset.length > 0) return fromPreset;
  }

  return pick(() => true);
}

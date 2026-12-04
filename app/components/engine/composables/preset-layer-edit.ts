/**
 * Links between presets and layers, and editing a slot inside a preset
 * (preset-layers plan §11, phases 3–4). Pure; re-exported from
 * `preset-layer-links.ts`.
 *
 * The slot edits work on the preset's *own* rows (`preset.categories`) and
 * return new rows for `OverwritePresetCommand`. In a variant, rows of its
 * base still show through where the variant has nothing of its own.
 */
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Preset, PresetCategory } from '~/utils/engine/preset-types';
import type { LayerFixtureId, LayerSlot } from '~/utils/layers/types';
import { fillsSlot } from '~/utils/layers/slots';
import { materializeLayer } from '~/utils/layers/materialize';
import { resolvedPresetById } from '~/utils/layers/resolve';
import { fixtureHasCategory } from '~/utils/layers/category-channels';
import { removeSlotFixtures, rowInSlot } from './preset-slots';

// ── Usage ────────────────────────────────────────────────────────────────────

/** Presets (not layers) with at least one row whose `source` is the layer. */
export function layerUsage(layerId: string, allPresets: readonly Preset[]): Preset[] {
  return allPresets.filter(p => !p.layer && p.categories.some(row => row.source === layerId));
}

/** layerId → usage count, per presets array (every preset edit replaces the array). */
const _usageCache = new WeakMap<readonly Preset[], Map<string, number>>();

/**
 * Map layerId → number of presets (not layers) that reference it. Built in
 * one pass on first call per presets array; later calls are one WeakMap hit.
 * Layers without usage are absent (read with `?? 0`). Do not mutate.
 */
export function layerUsageCounts(allPresets: Preset[]): Map<string, number> {
  const cached = _usageCache.get(allPresets);
  if (cached) return cached;
  const counts = new Map<string, number>();
  for (const p of allPresets) {
    if (p.layer) continue;
    // Count each preset once per layer, however many rows reference it.
    const seen = new Set<string>();
    for (const row of p.categories) {
      if (!row.source || seen.has(row.source)) continue;
      seen.add(row.source);
      counts.set(row.source, (counts.get(row.source) ?? 0) + 1);
    }
  }
  _usageCache.set(allPresets, counts);
  return counts;
}

// ── Slot edits ───────────────────────────────────────────────────────────────

/** `fixtureIds` as a set of string keys. */
function keySet(fixtureIds: readonly LayerFixtureId[]): Set<string> {
  return new Set(fixtureIds.map(String));
}

/**
 * New categories for `preset` with the slot of `fixtureIds` supplied by the
 * layer `layerId` (one `source` row). The fixtures leave every other row of
 * the slot; a `source` row of the same layer is extended instead of adding a
 * second one, so spatial content stays one frame. Fixtures without a
 * channel of the slot's category are skipped. Unchanged rows (a copy) when
 * `layerId` is not a layer of `slot` or no fixture is left.
 */
export function setSlotSource(
  preset: Preset,
  slot: LayerSlot,
  fixtureIds: readonly LayerFixtureId[],
  layerId: string,
  allPresets: Preset[],
  fixtures: readonly Fixture[],
): PresetCategory[] {
  const layer = resolvedPresetById(layerId, allPresets);
  // The layer (or variant, resolved) must have a part for the slot.
  if (!layer || !fillsSlot(layer, slot)) return [...preset.categories];
  const byId = new Map(fixtures.map(f => [String(f.id), f] as const));
  const ids = [...keySet(fixtureIds)]
    .map(k => byId.get(k))
    .filter((f): f is Fixture => !!f && fixtureHasCategory(f, slot.category))
    .map(f => f.id);
  if (ids.length === 0) return [...preset.categories];

  const rows = removeSlotFixtures(preset.categories, slot, keySet(ids));
  const own = rows.findIndex(row => row.source === layerId && rowInSlot(row, slot));
  if (own !== -1) {
    const row = rows[own]!;
    rows[own] = { ...row, fixtureIds: [...row.fixtureIds, ...ids] };
    return rows;
  }
  rows.push({ type: slot.category, label: layer.name, fixtureIds: ids, channels: [], source: layerId, layer: slot.layer });
  return rows;
}

/**
 * Materialized rows of a `source` row restricted to `ids`. The whole row is
 * materialized first (motion and gradients are spatial over its full
 * fixture set), then every row keeps only the detached fixtures; only the
 * layer's part of the row's slot counts.
 */
function inlineRow(row: PresetCategory, ids: ReadonlySet<string>, layer: Preset, slot: LayerSlot, fixtures: readonly Fixture[]): PresetCategory[] {
  const out: PresetCategory[] = [];
  for (const mat of materializeLayer(layer, fixtures, row.fixtureIds)) {
    if (mat.type !== slot.category) continue;
    const kept = mat.fixtureIds.filter(id => ids.has(String(id)));
    if (kept.length > 0) out.push({ ...mat, fixtureIds: kept, layer: mat.layer ?? slot.layer });
  }
  return out;
}

/**
 * New categories with the slot of `fixtureIds` inlined: every `source` row
 * of the slot on those fixtures is replaced by a materialized copy (no
 * `source`) for them; its other fixtures keep the link. Rows of unknown
 * layers are dropped for those fixtures.
 */
export function detachSlot(
  preset: Preset,
  slot: LayerSlot,
  fixtureIds: readonly LayerFixtureId[],
  allPresets: Preset[],
  fixtures: readonly Fixture[],
): PresetCategory[] {
  const ids = keySet(fixtureIds);
  const next: PresetCategory[] = [];
  for (const row of preset.categories) {
    if (!row.source || !rowInSlot(row, slot) || !row.fixtureIds.some(id => ids.has(String(id)))) {
      next.push(row);
      continue;
    }
    const rest = row.fixtureIds.filter(id => !ids.has(String(id)));
    if (rest.length > 0) next.push({ ...row, fixtureIds: rest });
    const layer = resolvedPresetById(row.source, allPresets);
    if (layer) next.push(...inlineRow(row, ids, layer, slot, fixtures));
  }
  return next;
}

/**
 * New categories with the slot of `fixtureIds` removed (inline rows and
 * `source` rows alike). `allPresets` / `fixtures` are part of the shared
 * signature of the slot edits; removing needs neither.
 */
export function clearSlot(
  preset: Preset,
  slot: LayerSlot,
  fixtureIds: readonly LayerFixtureId[],
  _allPresets: Preset[],
  _fixtures: readonly Fixture[],
): PresetCategory[] {
  return removeSlotFixtures(preset.categories, slot, keySet(fixtureIds));
}

/**
 * Rows of a resolved preset for one slot and fixture set, each narrowed to
 * those fixtures — the input of `abstractLayer` for "extract layer".
 * Pass a preset resolved with its `source` rows materialized
 * (`resolveActive(preset, NO_LAYERS, …)`); `source` rows themselves carry
 * no content and are skipped.
 */
export function slotRows(resolved: Preset, slot: LayerSlot, fixtureIds: readonly LayerFixtureId[]): PresetCategory[] {
  const ids = keySet(fixtureIds);
  const out: PresetCategory[] = [];
  for (const row of resolved.categories) {
    if (row.source || !rowInSlot(row, slot)) continue;
    const kept = row.fixtureIds.filter(id => ids.has(String(id)));
    if (kept.length === 0) continue;
    out.push(kept.length === row.fixtureIds.length ? row : { ...row, fixtureIds: kept });
  }
  return out;
}

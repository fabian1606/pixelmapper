/**
 * The composite of the active preset and the active layer assignments
 * (preset-layers plan §3.1).
 *
 * `resolveActive` turns "preset + layers" into one plain `Preset`, so
 * `applyPreset`, `stopPreset`, the flash stack and the unsaved-changes diff
 * keep working on a single preset:
 *
 * 1. the preset is resolved as before (`resolvePreset`, variants over base);
 *    `source` rows (phase 3) are materialized first;
 * 2. every assignment is materialized into ordinary rows (`materializeLayer`);
 *    layers are read through the variant resolver (`resolvedPresetList`), so
 *    a layer variant materializes its base content with its patch applied;
 * 3. per slot (fixture, category, layer) an assignment replaces the whole slot
 *    of the preset — for `steps` every channel row entry of the category on
 *    that fixture plus its steps-layer effect rows.
 *
 * Performance (plan §10): with no assignments and no `source` rows the result
 * is the very object `resolvePreset` returns (fast path, no extra work). All
 * other results are memoized on presets array identity + assignments array
 * identity + a cheap fixture-layout key, so a computed that re-runs on every
 * channel write never re-materializes.
 */
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Preset, PresetCategory } from '~/utils/engine/preset-types';
import type { EffectLayer } from '~/utils/effects/types';
import type { LayerAssignment, LayerSlot } from '~/utils/layers/types';
import { layerSlotsOf } from '~/utils/layers/slots';
import { materializeLayer } from '~/utils/layers/materialize';
import { resolvedPresetList } from '~/utils/layers/resolve';
import { resolvePreset } from './preset-resolve';
import { removeSlotFixtures } from './preset-slots';

/** Id of the composite when only layers are active (no preset). */
export const LAYERS_ONLY_PRESET_ID = '__layers__';

/** Shared empty assignment list (stable identity for memo keys). */
export const NO_LAYERS: readonly LayerAssignment[] = Object.freeze([]) as readonly LayerAssignment[];

// ── Source rows (phase 3) ────────────────────────────────────────────────────

/** True when `preset` or one of its bases has a `source` row. */
export function presetChainHasSources(preset: Preset, presetById: (id: string) => Preset | undefined): boolean {
  const seen = new Set<string>();
  let cur: Preset | undefined = preset;
  while (cur && !seen.has(cur.id)) {
    if (cur.categories.some(row => row.source)) return true;
    seen.add(cur.id);
    cur = cur.basePresetId ? presetById(cur.basePresetId) : undefined;
  }
  return false;
}

/**
 * Materialized rows of one layer on `fixtureIds`, each with `layer` set (the
 * contract of `materializeLayer`; enforced here so claims stay per slot).
 * With `slot`, only the part of that category (a `source` row links one
 * slot of a possibly multi-category layer).
 */
function materializeRows(layer: Preset, fixtures: readonly Fixture[], fixtureIds: readonly (string | number)[], slot?: LayerSlot): PresetCategory[] {
  const rows = materializeLayer(layer, fixtures, fixtureIds).map(row => (row.layer ? row : { ...row, layer: layer.layer }));
  return slot ? rows.filter(row => row.type === slot.category) : rows;
}

/**
 * Copy of `preset` with its `source` rows replaced by the materialized rows of
 * the referenced layer (rows of unknown layers are dropped). `tracked` records
 * every materialized channel snapshot / effect object with its layer, so the
 * rows can be re-annotated after `resolvePreset` merged a variant chain.
 */
function materializeSources(
  preset: Preset,
  presetById: (id: string) => Preset | undefined,
  fixtures: readonly Fixture[],
  tracked: WeakMap<object, EffectLayer>,
): Preset {
  if (!preset.categories.some(row => row.source)) return preset;
  const categories: PresetCategory[] = [];
  for (const row of preset.categories) {
    if (!row.source) {
      categories.push(row);
      continue;
    }
    const layer = presetById(row.source);
    // The row's own slot, when the layer has a part for it.
    const slot = layer ? layerSlotsOf(layer).find(s => s.category === row.type && s.layer === (row.layer ?? s.layer)) : undefined;
    if (!layer || !slot) {
      // Unknown source (layer deleted on another client, or not a layer):
      // the preset keeps its fixtures with the slot empty, so applying it
      // still resets the slot there instead of leaving older content.
      const { source: _gone, ...rest } = row;
      categories.push({ ...rest, channels: [], effect: undefined, layer: row.layer ?? 'steps' });
      continue;
    }
    for (const mat of materializeRows(layer, fixtures, row.fixtureIds, slot)) {
      for (const snap of mat.channels) tracked.set(snap, mat.layer!);
      if (mat.effect) tracked.set(mat.effect, mat.layer!);
      categories.push(mat);
    }
  }
  return { ...preset, categories };
}

/**
 * `resolvePreset` for a preset whose chain has `source` rows: every preset of
 * the chain is materialized, the chain is resolved over that copy, and rows
 * that consist only of materialized content get their `layer` back
 * (`resolvePreset` regroups rows and drops the field).
 */
function resolveWithSources(preset: Preset, allPresets: readonly Preset[], presetById: (id: string) => Preset | undefined, fixtures: readonly Fixture[]): Preset {
  const tracked = new WeakMap<object, EffectLayer>();
  // Ids of the variant chain: only these presets need materializing.
  const chain = new Set<string>();
  for (let cur: Preset | undefined = preset; cur && !chain.has(cur.id); cur = cur.basePresetId ? presetById(cur.basePresetId) : undefined) {
    chain.add(cur.id);
  }
  const materialized = allPresets.map(p => (chain.has(p.id) ? materializeSources(p, presetById, fixtures, tracked) : p));
  const self = materialized.find(p => p.id === preset.id) ?? materializeSources(preset, presetById, fixtures, tracked);
  const resolved = resolvePreset(self, materialized);
  if (resolved === self) return self;
  const categories = resolved.categories.map((row) => {
    if (row.layer) return row;
    const effectLayer = row.effect ? tracked.get(row.effect) : undefined;
    if (effectLayer) return { ...row, layer: effectLayer };
    if (row.channels.length > 0 && row.channels.every(s => tracked.get(s) === 'steps')) return { ...row, layer: 'steps' as const };
    return row;
  });
  return { ...resolved, categories };
}

// ── Memo ─────────────────────────────────────────────────────────────────────

/** Entries kept per (presets, assignments) pair (fixture layouts change rarely). */
const MAX_ENTRIES = 8;

/** presets array → assignments array → `${presetId}|${layoutKey}` → composite. */
const _activeCache = new WeakMap<readonly Preset[], WeakMap<readonly LayerAssignment[], Map<string, Preset | null>>>();

/** Mixes one number into a 32-bit FNV-style hash. */
function mix(h: number, n: number): number {
  return Math.imul(h ^ (Number.isFinite(n) ? Math.round(n * 1000) : 0), 16777619) >>> 0;
}

/**
 * Cheap key of what materialization reads from the fixtures: ids, position,
 * rotation, head and channel counts. O(fixtures), no allocation per fixture.
 */
export function fixtureLayoutKey(fixtures: readonly Fixture[]): string {
  let h = 2166136261;
  for (const f of fixtures) {
    const id = String(f.id);
    for (let i = 0; i < id.length; i++) h = mix(h, id.charCodeAt(i));
    h = mix(h, f.fixturePosition?.x ?? 0);
    h = mix(h, f.fixturePosition?.y ?? 0);
    h = mix(h, f.positionZ ?? 0);
    h = mix(h, f.rotation ?? 0);
    h = mix(h, f.tiltX ?? 0);
    h = mix(h, f.rollZ ?? 0);
    h = mix(h, f.beams?.length ?? 0);
    h = mix(h, f.channels?.length ?? 0);
  }
  return `${fixtures.length}:${h}`;
}

/** Cache bucket of one (presets, assignments) pair, created on first use. */
function cacheBucket(allPresets: readonly Preset[], assignments: readonly LayerAssignment[]): Map<string, Preset | null> {
  let byAssignments = _activeCache.get(allPresets);
  if (!byAssignments) _activeCache.set(allPresets, (byAssignments = new WeakMap()));
  let bucket = byAssignments.get(assignments);
  if (!bucket) byAssignments.set(assignments, (bucket = new Map()));
  return bucket;
}

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * The composite of `preset` (null = no preset) and `assignments`.
 *
 * Fast path: no assignments and no `source` rows → exactly
 * `resolvePreset(preset, allPresets)` (or null). Otherwise memoized; rows that
 * come from a layer carry `layer`. Assignments of unknown presets, of presets
 * that are no layers and of fixtures that no longer exist are ignored.
 */
export function resolveActive(
  preset: Preset | null,
  assignments: readonly LayerAssignment[],
  allPresets: Preset[],
  fixtures: readonly Fixture[],
): Preset | null {
  // Fast path: today's work, today's object. The chain walk only looks up
  // bases of variants (one `find` per level).
  if (assignments.length === 0) {
    if (!preset) return null;
    // Plain preset (no base): one scan of its own rows, no lookup.
    if (!preset.basePresetId) {
      if (!preset.categories.some(row => row.source)) return preset;
    } else if (!presetChainHasSources(preset, id => allPresets.find(p => p.id === id))) {
      return resolvePreset(preset, allPresets);
    }
  }

  const bucket = cacheBucket(allPresets, assignments);
  const key = `${preset?.id ?? ''}|${fixtureLayoutKey(fixtures)}`;
  const cached = bucket.get(key);
  if (cached !== undefined) return cached;

  const result = composeActive(preset, assignments, allPresets, fixtures);
  if (bucket.size >= MAX_ENTRIES) bucket.clear();
  bucket.set(key, result);
  return result;
}

/** Uncached `resolveActive` (the merge itself). */
function composeActive(
  preset: Preset | null,
  assignments: readonly LayerAssignment[],
  rawPresets: Preset[],
  fixtures: readonly Fixture[],
): Preset | null {
  // Layer variants resolved (memoized; the same array without variants).
  const allPresets = resolvedPresetList(rawPresets) as Preset[];
  const index = new Map(allPresets.map(p => [p.id, p] as const));
  const byId = (id: string) => index.get(id);
  const base = preset
    ? (presetChainHasSources(preset, byId) ? resolveWithSources(preset, allPresets, byId, fixtures) : resolvePreset(preset, allPresets))
    : null;

  const existing = new Set(fixtures.map(f => String(f.id)));
  let rows: PresetCategory[] = base ? base.categories : [];
  let changed = false;
  for (const a of assignments) {
    const layer = index.get(a.presetId);
    const slots = layer ? layerSlotsOf(layer) : [];
    if (!layer || slots.length === 0) continue;
    const ids = a.fixtureIds.filter(id => existing.has(String(id)));
    if (ids.length === 0) continue;
    // The assignment replaces each of its slots on its fixtures (plan L5/L6);
    // later assignments win per slot (multi-category layers overlap partly).
    const idSet = new Set(ids.map(String));
    for (const slot of slots) rows = removeSlotFixtures(rows, slot, idSet);
    rows = rows.concat(materializeRows(layer, fixtures, ids));
    changed = true;
  }

  if (!changed) return base;
  if (base) return { ...base, categories: rows };
  if (rows.length === 0) return null;
  return { id: LAYERS_ONLY_PRESET_ID, name: 'Layers', createdAt: '', categories: rows };
}

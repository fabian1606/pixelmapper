/**
 * Which layer supplies a slot in the active composite (preset-layers plan
 * §11): an assignment, or a `source` row of the active preset (or of a base
 * in its variant chain). Read by list rows and panel headers, so it is
 * cheap: one index per (presets array, assignments array, active preset id)
 * is built on first use, and each (slot, fixture-id array) answer is
 * memoized on top of it. Later calls are a few map lookups.
 *
 * The index works on the inputs of the composite instead of the composite
 * itself: `resolveActive` materializes `source` rows and so loses which
 * layer a row came from.
 */
import type { Preset } from '~/utils/engine/preset-types';
import type { LayerAssignment, LayerFixtureId, LayerSlot } from '~/utils/layers/types';
import { layerSlotsOf } from '~/utils/layers/slots';
import { resolvedPresetMap } from '~/utils/layers/resolve';
import { useEngineStore } from '~/stores/engine-store';
import { rowLayer, slotKey } from './preset-slots';

/** slotKey → fixture key → layer id supplying it (null = the preset's own content). */
export type SlotSourceIndex = Map<string, Map<string, string | null>>;

/** Index plus the answers already given for it. */
interface Entry {
  index: SlotSourceIndex;
  /** fixture-id array → slotKey → answer. */
  answers: WeakMap<readonly LayerFixtureId[], Map<string, string | null>>;
}

/** presets array → assignments array → active preset id → entry. */
const _cache = new WeakMap<readonly Preset[], WeakMap<readonly LayerAssignment[], Map<string, Entry>>>();

/** Sets `layerId` (or null) as the source of `slot` on `ids`. */
function put(index: SlotSourceIndex, key: string, ids: readonly LayerFixtureId[], layerId: string | null): void {
  let bySlot = index.get(key);
  if (!bySlot) index.set(key, (bySlot = new Map()));
  for (const id of ids) bySlot.set(String(id), layerId);
}

/**
 * Builds the slot-source index of `preset` (null = none) with `assignments`.
 * The variant chain is walked base first, so a variant's row overrides its
 * base on the same fixture (an inline row there makes the slot the preset's
 * own); assignments override the preset. Pure.
 */
export function buildSlotSourceIndex(
  preset: Preset | null,
  assignments: readonly LayerAssignment[],
  allPresets: readonly Preset[],
): SlotSourceIndex {
  const byId = new Map(allPresets.map(p => [p.id, p] as const));
  const index: SlotSourceIndex = new Map();
  const chain: Preset[] = [];
  const seen = new Set<string>();
  for (let cur: Preset | undefined = preset ?? undefined; cur && !seen.has(cur.id); cur = cur.basePresetId ? byId.get(cur.basePresetId) : undefined) {
    seen.add(cur.id);
    chain.unshift(cur);
  }
  for (const p of chain) {
    for (const row of p.categories) put(index, slotKey({ category: row.type, layer: rowLayer(row) }), row.fixtureIds, row.source ?? null);
  }
  // Assigned layers resolved (a variant has no own content to read the slot from).
  const layers = resolvedPresetMap(allPresets);
  for (const a of assignments) {
    const layer = layers.get(a.presetId);
    // Every slot of the layer (later assignments win per slot, as in the composite).
    for (const slot of layer ? layerSlotsOf(layer) : []) put(index, slotKey(slot), a.fixtureIds, a.presetId);
  }
  return index;
}

/** Layer id when every fixture gets `slot` from the same layer, else null (empty set: null). */
export function slotSourceOf(index: SlotSourceIndex, slot: LayerSlot, fixtureIds: readonly LayerFixtureId[]): string | null {
  const bySlot = index.get(slotKey(slot));
  if (!bySlot || fixtureIds.length === 0) return null;
  const first = bySlot.get(String(fixtureIds[0])) ?? null;
  if (first === null) return null;
  for (let i = 1; i < fixtureIds.length; i++) {
    if (bySlot.get(String(fixtureIds[i])) !== first) return null;
  }
  return first;
}

/** Entry for the current store state (built on first use). */
function currentEntry(): Entry {
  const engineStore = useEngineStore();
  const presets = engineStore.savedPresets;
  const layers = engineStore.activeLayers;
  const activeId = engineStore.selectedPresetId ?? '';
  let byLayers = _cache.get(presets);
  if (!byLayers) _cache.set(presets, (byLayers = new WeakMap()));
  let byActive = byLayers.get(layers);
  if (!byActive) byLayers.set(layers, (byActive = new Map()));
  let entry = byActive.get(activeId);
  if (!entry) {
    const active = activeId ? presets.find(p => p.id === activeId) ?? null : null;
    entry = { index: buildSlotSourceIndex(active, layers, presets), answers: new WeakMap() };
    // Only the current active preset matters; older entries of this pair go.
    byActive.clear();
    byActive.set(activeId, entry);
  }
  return entry;
}

/**
 * Which layer supplies `slot` on `fixtureIds` in the active composite: the
 * layer preset id when all of them get it from one layer (assignment or
 * `source` row), else null. Reactive (reads the store); pass a stable
 * fixture-id array (e.g. a row's `fixtureIds`) to hit the per-array memo.
 */
export function activeSlotSource(slot: LayerSlot, fixtureIds: readonly LayerFixtureId[]): string | null {
  const entry = currentEntry();
  let bySlot = entry.answers.get(fixtureIds);
  if (!bySlot) entry.answers.set(fixtureIds, (bySlot = new Map()));
  const key = slotKey(slot);
  const cached = bySlot.get(key);
  if (cached !== undefined) return cached;
  const answer = slotSourceOf(entry.index, slot, fixtureIds);
  bySlot.set(key, answer);
  return answer;
}

// ── Supplied layers ──────────────────────────────────────────────────────────

/** presets array → assignments array → active preset id → ids of the layers that supply a slot. */
const _supplied = new WeakMap<readonly Preset[], WeakMap<readonly LayerAssignment[], Map<string, ReadonlySet<string>>>>();

/**
 * Ids of the layers that supply at least one of their slots on at least one
 * fixture (the "active" / lit state of a layer): through an assignment, or —
 * with `activePreset` — through a `source` row of the active preset's chain.
 * A multi-category layer whose every slot a later assignment took over is
 * assigned but supplies nothing. Memoized per (presets, assignments, active
 * preset id); pure otherwise.
 */
export function suppliedLayerIds(
  assignments: readonly LayerAssignment[],
  allPresets: readonly Preset[],
  activePreset: Preset | null = null,
): ReadonlySet<string> {
  let byLayers = _supplied.get(allPresets);
  if (!byLayers) _supplied.set(allPresets, (byLayers = new WeakMap()));
  let byActive = byLayers.get(assignments);
  if (!byActive) byLayers.set(assignments, (byActive = new Map()));
  const key = activePreset?.id ?? '';
  const cached = byActive.get(key);
  if (cached) return cached;
  const out = new Set<string>();
  if (assignments.length > 0 || activePreset) {
    const index = buildSlotSourceIndex(activePreset, assignments, allPresets);
    for (const bySlot of index.values()) for (const id of bySlot.values()) if (id) out.add(id);
  }
  byActive.set(key, out);
  return out;
}

/**
 * Deleting a layer preset (preset-layers plan §7): rows of other presets that
 * reference it (`source`) get its content materialized inline first, and its
 * assignments end. Planned once per execute so undo restores exactly what
 * changed. Ordinary presets touch nothing here (today's delete path).
 *
 * Layer variants: deleting a base layer leaves its variants in the list, as
 * deleting a preset base does (they are orphaned and hidden; undo brings the
 * base back and they resolve again). Since an orphaned variant resolves to
 * nothing, what it showed is kept: rows referencing a variant of the deleted
 * base are inlined too, and the variants' assignments end with the base's.
 */
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Preset, PresetCategory } from '~/utils/engine/preset-types';
import type { LayerAssignment } from '~/utils/layers/types';
import { layerSlotsOf, unassignLayer } from '~/utils/layers/slots';
import { resolvedPresetMap } from '~/utils/layers/resolve';
import { materializeLayer } from '~/utils/layers/materialize';
import { useEngineStore } from '~/stores/engine-store';
import { sameAssignments } from '../composables/preset-slots';

/** What the delete needs besides the preset list. */
export interface LayerDeleteHost {
  getFixtures: () => readonly Fixture[];
  getActiveLayers: () => readonly LayerAssignment[];
  /** Replaces the assignments (no transition: what is on stays on, as unsaved changes). */
  setActiveLayers: (next: LayerAssignment[]) => void;
}

/** The changes one delete makes besides removing the preset. */
export interface LayerDeleteCleanup {
  /** Presets whose `source` rows were materialized (before / after). */
  replaced: { before: Preset; after: Preset }[];
  /** Assignments before the delete. */
  layersBefore: readonly LayerAssignment[];
  /** Assignments after the delete; null when they do not change. */
  layersAfter: LayerAssignment[] | null;
}

/** Host over the engine store (lazy: the store is read only when needed). */
export function engineLayerDeleteHost(): LayerDeleteHost {
  return {
    getFixtures: () => useEngineStore().flatFixtures,
    getActiveLayers: () => useEngineStore().activeLayers,
    setActiveLayers: (next) => { useEngineStore().activeLayers = next; },
  };
}

/**
 * `rows` with every `source` row of one of `layers` (resolved, by id)
 * replaced by the materialized part of the row's slot.
 */
function inlineSourceRows(rows: readonly PresetCategory[], layers: ReadonlyMap<string, Preset>, fixtures: readonly Fixture[]): PresetCategory[] {
  return rows.flatMap((row) => {
    const layer = row.source ? layers.get(row.source) : undefined;
    if (!layer) return [row];
    if (layerSlotsOf(layer).length === 0) return [];
    // Materialized rows keep `layer`, so they still claim only their slot.
    return materializeLayer(layer, fixtures, row.fixtureIds)
      .filter(r => r.type === row.type)
      .map(r => (r.layer ? r : { ...r, layer: layer.layer }));
  });
}

/** Plans the layer cleanup for deleting `presetId` (pure apart from reading the host). */
export function planLayerDelete(presetId: string, presets: readonly Preset[], host: LayerDeleteHost): LayerDeleteCleanup {
  const none: LayerDeleteCleanup = { replaced: [], layersBefore: [], layersAfter: null };
  const deleted = presets.find(p => p.id === presetId);
  if (!deleted?.layer) return none;

  // The deleted layer and, for a base, its variants (they resolve to nothing without it).
  const resolved = resolvedPresetMap(presets);
  const gone = new Map<string, Preset>();
  for (const p of presets) {
    if (p.id !== presetId && !(p.layer && p.basePresetId === presetId)) continue;
    const r = resolved.get(p.id);
    if (r) gone.set(p.id, r);
  }
  const referencing = presets.filter(p => !gone.has(p.id) && p.categories.some(r => !!r.source && gone.has(r.source)));
  const fixtures = referencing.length > 0 ? host.getFixtures() : [];
  const replaced = referencing.map(before => ({
    before,
    after: { ...before, categories: inlineSourceRows(before.categories, gone, fixtures) },
  }));

  const layersBefore = host.getActiveLayers();
  let after: LayerAssignment[] = [...layersBefore];
  for (const id of gone.keys()) after = unassignLayer(after, id);
  return { replaced, layersBefore, layersAfter: sameAssignments(after, layersBefore) ? null : after };
}

/** `presets` with the planned replacements applied (in place of the array copy). */
export function applyLayerDelete(cleanup: LayerDeleteCleanup | null, presets: Preset[]): Preset[] {
  for (const { before, after } of cleanup?.replaced ?? []) {
    const i = presets.findIndex(p => p.id === before.id);
    if (i !== -1) presets[i] = after;
  }
  return presets;
}

/**
 * Assignments after undoing the delete of layer `presetId`: exactly the ones
 * from before when nothing changed them since; else the current ones plus
 * the deleted layer's old assignments on the fixtures whose slot is still
 * free (layer activation is not undoable, so changes made in between stay).
 */
export function restoreLayerAssignments(
  presetId: string,
  cleanup: LayerDeleteCleanup,
  current: readonly LayerAssignment[],
  presets: readonly Preset[],
): LayerAssignment[] {
  if (cleanup.layersAfter && sameAssignments(current, cleanup.layersAfter)) return [...cleanup.layersBefore];
  const byId = resolvedPresetMap(presets);
  // Assignments the delete ended: the layer's and its variants'.
  const ended = new Set<string>();
  for (const a of cleanup.layersBefore) {
    if (cleanup.layersAfter?.some(b => b.presetId === a.presetId)) continue;
    ended.add(a.presetId);
  }
  ended.add(presetId);
  const next = [...current];
  for (const id of ended) {
    const deleted = byId.get(id);
    const slots = deleted ? layerSlotsOf(deleted) : [];
    if (slots.length === 0) continue;
    const keys = new Set(slots.map(s => `${s.category}:${s.layer}`));
    // Fixtures whose slots another assignment holds now (plan L5).
    const taken = new Set<string>();
    for (const a of next) {
      const s = byId.get(a.presetId);
      if (s && layerSlotsOf(s).some(o => keys.has(`${o.category}:${o.layer}`))) for (const x of a.fixtureIds) taken.add(String(x));
    }
    for (const a of cleanup.layersBefore) {
      if (a.presetId !== id) continue;
      const ids = a.fixtureIds.filter(x => !taken.has(String(x)));
      if (ids.length > 0) next.push({ presetId: id, fixtureIds: ids });
    }
  }
  return next;
}

/** `presets` with the planned replacements reverted (in place of the array copy). */
export function revertLayerDelete(cleanup: LayerDeleteCleanup | null, presets: Preset[]): Preset[] {
  for (const { before } of cleanup?.replaced ?? []) {
    const i = presets.findIndex(p => p.id === before.id);
    if (i !== -1) presets[i] = before;
  }
  return presets;
}

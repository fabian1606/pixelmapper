/**
 * Which layers may supply which fixtures when a full capture (Save Preset,
 * Save selection, Overwrite of a base preset) is turned into `source` rows
 * by `linkUnchangedLayerSlots` (plan §4.1).
 *
 * The active composite takes a slot from two places: the `source` rows of
 * the active preset (and of its base, for a variant) and the active layer
 * assignments, which win per slot (L5). Without the first, overwriting a
 * preset that links a layer silently turned the link into a copy and the
 * layer's usage count dropped. Candidates are listed in the composite's
 * order; a later one takes its fixtures out of earlier ones of the same
 * slot. Entries are never merged: every row / assignment is materialized
 * on its own fixture set (its own frame), as the composite does.
 * `linkUnchangedLayerSlots` still compares the content, so a candidate whose
 * slot was edited stays inline.
 *
 * Pure; runs on click only.
 */
import type { Preset } from '~/utils/engine/preset-types';
import type { LayerAssignment, LayerFixtureId, LayerSlot } from '~/utils/layers/types';
import { fillsSlot, layerSlotsOf } from '~/utils/layers/slots';
import { resolvedPresetMap } from '~/utils/layers/resolve';
import { rowLayer } from '~/components/engine/composables/preset-slots';

/** The preset and its bases, base first (cycle-safe). */
function chainOf(preset: Preset, byId: ReadonlyMap<string, Preset>): Preset[] {
  const chain: Preset[] = [];
  const seen = new Set<string>();
  let cur: Preset | undefined = preset;
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    chain.unshift(cur);
    cur = cur.basePresetId ? byId.get(cur.basePresetId) : undefined;
  }
  return chain;
}

/** Candidate with the slots it fills (empty for unknown layers, kept untouched). */
interface Candidate {
  assignment: LayerAssignment;
  slots: readonly LayerSlot[];
}

/** True when two slot lists share a slot. */
function overlap(a: readonly LayerSlot[], b: readonly LayerSlot[]): boolean {
  return a.some(x => b.some(y => x.layer === y.layer && x.category === y.category));
}

/** Adds `next`, removing its fixtures from earlier candidates that share a slot with it. */
function push(list: Candidate[], next: Candidate): Candidate[] {
  const out: Candidate[] = [];
  const taken = new Set(next.assignment.fixtureIds.map(String));
  for (const c of list) {
    if (!overlap(c.slots, next.slots)) { out.push(c); continue; }
    const rest: LayerFixtureId[] = c.assignment.fixtureIds.filter(id => !taken.has(String(id)));
    if (rest.length === c.assignment.fixtureIds.length) out.push(c);
    else if (rest.length > 0) out.push({ slots: c.slots, assignment: { presetId: c.assignment.presetId, fixtureIds: rest } });
  }
  out.push(next);
  return out;
}

/**
 * Link candidates of a full capture: the `source` rows of `activePreset`'s
 * chain as assignments, then the active layer assignments on top.
 */
export function linkCandidates(
  activePreset: Preset | null,
  activeLayers: readonly LayerAssignment[],
  allPresets: readonly Preset[],
): LayerAssignment[] {
  if (!activePreset) return [...activeLayers];
  // Layers resolved (variants merged, parts normalized); other presets as stored.
  const byId = resolvedPresetMap(allPresets);
  let list: Candidate[] = [];
  for (const member of chainOf(activePreset, byId)) {
    for (const row of member.categories) {
      const layer = row.source ? byId.get(row.source) : undefined;
      // A `source` row takes one slot (its row type + layer) from the layer.
      const slot: LayerSlot = { layer: rowLayer(row), category: row.type };
      if (!layer || !fillsSlot(layer, slot) || row.fixtureIds.length === 0) continue;
      list = push(list, { slots: [slot], assignment: { presetId: layer.id, fixtureIds: [...row.fixtureIds] } });
    }
  }
  if (list.length === 0) return [...activeLayers];
  for (const a of activeLayers) {
    const layer = byId.get(a.presetId);
    list = push(list, { slots: layer ? layerSlotsOf(layer) : [], assignment: a });
  }
  return list.map(c => c.assignment);
}

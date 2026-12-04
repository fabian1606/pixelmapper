/**
 * Slots of preset rows (preset-layers plan L5/L6): which (category, layer)
 * a row fills, taking fixtures out of a slot, and the "scene" rule that a
 * preset clears the layer assignments in the slots it fills (plan §3.3).
 * Pure helpers shared by `preset-stack.ts` and the activation code.
 */
import type { Preset, PresetCategory } from '~/utils/engine/preset-types';
import type { EffectLayer } from '~/utils/effects/types';
import type { LayerAssignment, LayerSlot } from '~/utils/layers/types';
import { layerSlotsOf } from '~/utils/layers/slots';
import { resolvedPresetMap } from '~/utils/layers/resolve';

/**
 * Layer a row fills: its own `layer`, else its effect's layer, else `steps`
 * (a channel row of an ordinary preset holds values).
 */
export function rowLayer(row: PresetCategory): EffectLayer {
  return row.layer ?? row.effect?.layer ?? 'steps';
}

/** True when `row` belongs to `slot` (category + layer). */
export function rowInSlot(row: PresetCategory, slot: LayerSlot): boolean {
  return row.type === slot.category && rowLayer(row) === slot.layer;
}

/** Key of a slot (`category:layer`). */
export function slotKey(slot: LayerSlot): string {
  return `${slot.category}:${slot.layer}`;
}

/** True when two slots are the same. */
export function sameSlot(a: LayerSlot, b: LayerSlot): boolean {
  return a.layer === b.layer && a.category === b.category;
}

/**
 * Takes the fixtures `ids` (as strings) out of every row of `slot`; rows left
 * without fixtures are dropped. Untouched rows keep their identity.
 */
export function removeSlotFixtures(rows: readonly PresetCategory[], slot: LayerSlot, ids: ReadonlySet<string>): PresetCategory[] {
  const next: PresetCategory[] = [];
  for (const row of rows) {
    if (!rowInSlot(row, slot) || !row.fixtureIds.some(id => ids.has(String(id)))) {
      next.push(row);
      continue;
    }
    const rest = row.fixtureIds.filter(id => !ids.has(String(id)));
    if (rest.length > 0) next.push({ ...row, fixtureIds: rest });
  }
  return next;
}

/**
 * Slots (`slotKey` → fixture ids as strings) a resolved preset fills:
 * channel rows fill `steps`, effect rows their effect's layer, layer rows
 * their layer.
 */
export function filledSlots(resolved: Preset | null): Map<string, Set<string>> {
  const filled = new Map<string, Set<string>>();
  for (const row of resolved?.categories ?? []) {
    const key = slotKey({ category: row.type, layer: rowLayer(row) });
    let set = filled.get(key);
    if (!set) filled.set(key, (set = new Set()));
    for (const id of row.fixtureIds) set.add(String(id));
  }
  return filled;
}

/**
 * The assignments without the fixtures whose slot the resolved preset fills
 * (plan §3.3: activating a preset clears the assignments in the slots it
 * fills and keeps the others). A multi-category layer leaves a fixture
 * when the preset fills any of its slots there (the preset wins the
 * fixture; the layer's other slots on it end too). Returns `assignments` itself when nothing
 * changes, so callers can detect "no change" by identity.
 */
export function clearSlotsFilledBy(
  assignments: readonly LayerAssignment[],
  resolved: Preset | null,
  allPresets: readonly Preset[],
): readonly LayerAssignment[] {
  if (assignments.length === 0 || !resolved) return assignments;
  const filled = filledSlots(resolved);
  // Layer variants resolved (memoized per array).
  const index = resolvedPresetMap(allPresets);
  let changed = false;
  const next: LayerAssignment[] = [];
  for (const a of assignments) {
    const layer = index.get(a.presetId);
    const gone = new Set<string>();
    for (const slot of layer ? layerSlotsOf(layer) : []) {
      for (const id of filled.get(slotKey(slot)) ?? []) gone.add(id);
    }
    if (gone.size === 0 || !a.fixtureIds.some(id => gone.has(String(id)))) {
      next.push(a);
      continue;
    }
    changed = true;
    const rest = a.fixtureIds.filter(id => !gone.has(String(id)));
    if (rest.length > 0) next.push({ presetId: a.presetId, fixtureIds: rest });
  }
  return changed ? next : assignments;
}

/** True when two assignment lists are equal (same layers on the same fixtures, in order). */
export function sameAssignments(a: readonly LayerAssignment[], b: readonly LayerAssignment[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((x, i) => {
    const y = b[i]!;
    return x.presetId === y.presetId && x.fixtureIds.length === y.fixtureIds.length
      && x.fixtureIds.every((id, j) => String(id) === String(y.fixtureIds[j]));
  });
}

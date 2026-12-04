/**
 * Saving a preset with links to layers (preset-layers plan §4.1, phase 3).
 *
 * `extractCategories(fixtures, effects, null)` captures the full programmer
 * state inline. `linkUnchangedLayerSlots` then replaces every slot that is
 * still exactly what an active assignment put there by one `source` row
 * (`{ type, label, fixtureIds, channels: [], source, layer }`), so the saved
 * preset references the layer instead of a copy. Pure; called on save only
 * (materializes once per assignment, never per frame).
 */
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Channel } from '~/utils/engine/core/channel';
import type { Preset, PresetCategory, PresetChannelSnapshot } from '~/utils/engine/preset-types';
import type { LayerAssignment, LayerSlot } from '~/utils/layers/types';
import { isEffectEmpty } from '~/utils/effects/defaults';
import { layerSlotsOf } from '~/utils/layers/slots';
import { materializeLayer } from '~/utils/layers/materialize';
import { resolvedPresetMap } from '~/utils/layers/resolve';
import { getCategoryType } from './preset-helpers';
import { chaserConfigDiffers, effectContentFingerprint } from './preset-effects';
import { removeSlotFixtures, rowInSlot } from './preset-slots';

// Usage counts and slot edits inside a preset (plan §11) live in a sibling
// file; re-exported so callers import every link helper from here.
export { layerUsage, layerUsageCounts, setSlotSource, detachSlot, clearSlot, slotRows } from './preset-layer-edit';

// ── Comparison ───────────────────────────────────────────────────────────────

/** True when a snapshot programs nothing beyond the channel's default (absent = default). */
function isDefaultSnap(snap: PresetChannelSnapshot | undefined, ch: Channel): boolean {
  if (!snap) return true;
  return snap.stepValues.every(v => v === ch.defaultValue) && (!snap.chaserConfig || snap.chaserConfig.stepsCount <= 1);
}

/** True when two channel snapshots program the same (absent = default). */
function sameChannel(a: PresetChannelSnapshot | undefined, b: PresetChannelSnapshot | undefined, ch: Channel): boolean {
  if (isDefaultSnap(a, ch) && isDefaultSnap(b, ch)) return true;
  if (!a || !b) return false;
  if (a.stepValues.join(',') !== b.stepValues.join(',')) return false;
  if (a.chaserConfig && b.chaserConfig) return !chaserConfigDiffers(a.chaserConfig, b.chaserConfig);
  return a.chaserConfig === b.chaserConfig;
}

/** Channel snapshots of `fixtureId` by channel index from the channel rows of `slot`. */
function channelSnaps(rows: readonly PresetCategory[], slot: LayerSlot, fixtureId: string): Map<number, PresetChannelSnapshot> {
  const out = new Map<number, PresetChannelSnapshot>();
  for (const row of rows) {
    if (row.effect || !rowInSlot(row, slot) || !row.fixtureIds.some(id => String(id) === fixtureId)) continue;
    for (const snap of row.channels) out.set(snap.channelIndex, snap);
  }
  return out;
}

/** Fingerprint of an effect row: content plus its (sorted) fixture set. */
function effectRowKey(row: PresetCategory): string {
  return `${effectContentFingerprint(row.effect!)}#${row.fixtureIds.map(String).sort().join(',')}`;
}

/**
 * Sorted effect-row keys of `slot` touching `ids`. Gradient-only `steps`
 * effects are left out: a captured preset holds gradients baked into its
 * channel rows (no gradient row), and the channel comparison below checks
 * those baked values against the materialized (baked) rows.
 */
function effectKeys(rows: readonly PresetCategory[], slot: LayerSlot, ids: ReadonlySet<string>): string[] {
  return rows
    .filter(row => row.effect && !isEffectEmpty(row.effect) && rowInSlot(row, slot) && row.fixtureIds.some(id => ids.has(String(id))))
    .map(effectRowKey)
    .sort();
}

/**
 * True when the programmer rows hold exactly what the layer materializes on
 * `ids`: every channel of the slot's category on every fixture, and the
 * slot's effect rows with the same content and fixture set.
 */
function slotUnchanged(
  rows: readonly PresetCategory[],
  materialized: readonly PresetCategory[],
  slot: LayerSlot,
  ids: readonly (string | number)[],
  fixtureById: ReadonlyMap<string, Fixture>,
): boolean {
  const idSet = new Set(ids.map(String));
  if (effectKeys(rows, slot, idSet).join('|') !== effectKeys(materialized, slot, idSet).join('|')) return false;
  if (slot.layer !== 'steps') return true;
  for (const id of idSet) {
    const fixture = fixtureById.get(id);
    if (!fixture) continue;
    const live = channelSnaps(rows, slot, id);
    const mat = channelSnaps(materialized, slot, id);
    for (let i = 0; i < fixture.channels.length; i++) {
      const ch = fixture.channels[i]!;
      if (getCategoryType(ch.type) !== slot.category) continue;
      if (!sameChannel(live.get(i), mat.get(i), ch)) return false;
    }
  }
  return true;
}

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Replaces the slots of `rows` (from `extractCategories(fixtures, effects,
 * null)`) that are unchanged from an active assignment by `source` rows.
 * An assignment is linked only as a whole (motion and gradients are spatial
 * over the whole fixture set); a slot edited on any of its fixtures stays
 * inline. Assignments of unknown presets or vanished fixtures are skipped.
 */
export function linkUnchangedLayerSlots(
  rows: readonly PresetCategory[],
  assignments: readonly LayerAssignment[],
  allPresets: readonly Preset[],
  fixtures: readonly Fixture[],
): PresetCategory[] {
  let next = [...rows];
  if (assignments.length === 0) return next;
  const fixtureById = new Map(fixtures.map(f => [String(f.id), f] as const));
  // Layer variants resolved (memoized per array).
  const presetById = resolvedPresetMap(allPresets);
  for (const a of assignments) {
    const layer = presetById.get(a.presetId);
    const slots = layer ? layerSlotsOf(layer) : [];
    if (!layer || slots.length === 0) continue;
    const ids = a.fixtureIds.filter(id => fixtureById.has(String(id)));
    if (ids.length === 0) continue;
    const materialized = materializeLayer(layer, fixtures, ids);
    // Each slot (part) is linked on its own: one `source` row per slot, on
    // the fixtures that have its category.
    for (const slot of slots) {
      const partRows = materialized.filter(row => row.type === slot.category);
      const partIds = ids.filter(id => partRows.some(row => row.fixtureIds.some(x => String(x) === String(id))));
      if (partIds.length === 0) continue;
      if (!slotUnchanged(next, partRows, slot, partIds, fixtureById)) continue;
      next = removeSlotFixtures(next, slot, new Set(partIds.map(String)));
      next.push({ type: slot.category, label: layer.name, fixtureIds: [...partIds], channels: [], source: layer.id, layer: slot.layer });
    }
  }
  return next;
}

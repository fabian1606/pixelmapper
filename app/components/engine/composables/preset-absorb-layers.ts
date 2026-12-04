/**
 * Saving a running preset that has layers on top (preset-layers plan, "save
 * in the preset links the layers"). With a layer assigned over the active
 * preset and nothing edited there are no unsaved changes, yet the running
 * look differs from the stored preset. This module tells when that is the
 * case and makes the overwrite / new variant take the layers over:
 *
 * - `presetDiffersByLayers`: an assignment supplies a slot on a fixture
 *   where the preset (its chain) does not already link that same layer.
 *   Memoized per (presets, assignments, preset id); built from the
 *   slot-source index, no capture (plan §10).
 * - `assignmentsAfterSave`: the assignments left once the preset holds the
 *   look itself — the scene rule `clearSlotsFilledBy` against the saved
 *   preset (linked slots as `source` rows, edited ones inline), so the
 *   composite and the output stay the same.
 * - `withAssignmentsAfter`: wraps the preset command so execute / undo also
 *   switch the assignments (one undo step; persisted as the inner command,
 *   the assignment change persists as `SetActiveLayers` like any other).
 */
import type { Command } from './use-history';
import type { SerializableCommand } from '~/components/engine/commands/serializable-command';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Preset, PresetCategory } from '~/utils/engine/preset-types';
import type { LayerAssignment } from '~/utils/layers/types';
import { buildSlotSourceIndex } from './layer-slot-state';
import { NO_LAYERS, resolveActive } from './preset-stack';
import { clearSlotsFilledBy } from './preset-slots';
import { setActiveLayers } from './layer-activation';

// ── Flag ─────────────────────────────────────────────────────────────────────

/** presets array → assignments array → preset id → answer. */
const _differs = new WeakMap<readonly Preset[], WeakMap<readonly LayerAssignment[], Map<string, boolean>>>();

/**
 * True when an active assignment supplies a slot on a fixture that the
 * preset (with its variant chain) does not already take from that layer.
 */
export function presetDiffersByLayers(preset: Preset | null, assignments: readonly LayerAssignment[], allPresets: readonly Preset[]): boolean {
  if (!preset || assignments.length === 0) return false;
  let byLayers = _differs.get(allPresets);
  if (!byLayers) _differs.set(allPresets, (byLayers = new WeakMap()));
  let byPreset = byLayers.get(assignments);
  if (!byPreset) byLayers.set(assignments, (byPreset = new Map()));
  const cached = byPreset.get(preset.id);
  if (cached !== undefined) return cached;

  const own = buildSlotSourceIndex(preset, [], allPresets);
  const layered = buildSlotSourceIndex(null, assignments, allPresets);
  let differs = false;
  for (const [slot, byFixture] of layered) {
    const mine = own.get(slot);
    for (const [fixture, layerId] of byFixture) {
      if (layerId && mine?.get(fixture) !== layerId) {
        differs = true;
        break;
      }
    }
    if (differs) break;
  }
  byPreset.set(preset.id, differs);
  return differs;
}

// ── Assignments after the save ───────────────────────────────────────────────

/**
 * Assignments left after the preset `presetId` stores `categories` (an
 * overwrite, or a new variant given as `preset`): those in slots the saved
 * preset fills on their fixtures end (it supplies them itself now).
 * Returns `assignments` itself when nothing changes.
 */
export function assignmentsAfterSave(
  preset: Preset,
  categories: PresetCategory[],
  assignments: readonly LayerAssignment[],
  allPresets: readonly Preset[],
  fixtures: readonly Fixture[],
): readonly LayerAssignment[] {
  if (assignments.length === 0) return assignments;
  const saved: Preset = { ...preset, categories };
  const known = allPresets.some(p => p.id === preset.id);
  const presets = known ? allPresets.map(p => (p.id === preset.id ? saved : p)) : [...allPresets, saved];
  const resolved = resolveActive(saved, NO_LAYERS, presets, fixtures);
  return clearSlotsFilledBy(assignments, resolved, presets);
}

// ── Command wrapper ──────────────────────────────────────────────────────────

/** Preset command plus the assignment switch, as one undo step. */
class AssignmentsAfterCommand implements SerializableCommand {
  readonly commandType: string;
  description: string;

  constructor(
    private inner: SerializableCommand,
    private before: readonly LayerAssignment[],
    private after: readonly LayerAssignment[],
    private apply: (next: readonly LayerAssignment[]) => void,
  ) {
    this.commandType = inner.commandType;
    this.description = inner.description;
  }

  /** The inner command's payload (replayed as the inner command). */
  toPayload() {
    return this.inner.toPayload();
  }

  execute() {
    this.inner.execute();
    if (this.after !== this.before) this.apply(this.after);
  }

  undo() {
    this.inner.undo();
    if (this.after !== this.before) this.apply(this.before);
  }
}

/**
 * Wraps `inner` so execute switches the assignments to `after` and undo
 * back to `before` (through `setActiveLayers` by default: one transition,
 * persisted and broadcast like any assignment change).
 */
export function withAssignmentsAfter(
  inner: SerializableCommand,
  before: readonly LayerAssignment[],
  after: readonly LayerAssignment[],
  apply: (next: readonly LayerAssignment[]) => void = next => setActiveLayers(next),
): Command {
  return new AssignmentsAfterCommand(inner, before, after, apply);
}

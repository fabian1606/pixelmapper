import type { Preset } from '~/utils/engine/preset-types';
import type { LayerAssignment, LayerContent } from '~/utils/layers/types';
import { type SerializableCommand, type ReplayContext, registerCommand } from './serializable-command';
import { applyActiveState, settlePresetSelection } from '../composables/preset-transition';
import { sameAssignments } from '../composables/preset-slots';
import { cloneLayerAssignments } from '~/utils/engine/serialize';
import { writeLayerContent } from '~/utils/layers/variants';
import type { EffectsHost } from './set-effect-command';
// Side-effect import — registers `SaveLayerPreset` (package F's command) for
// change-log replay. This module is always loaded (engine store →
// preset-commands → here), so replay on project load never depends on the
// presets panel having been opened.
import '~/components/engine/presets/save-layer-preset-command';

/**
 * Replay-only command for "active layer assignments changed" (preset-layers
 * plan §7). Persisted to the change tail by `setActiveLayers` (not via the
 * undo stack — like preset activation, layer activation is not undoable).
 * On project load it re-runs the full transition so the restored fixture
 * state matches the persisted `activeLayers`.
 */
export class SetActiveLayersCommand implements SerializableCommand {
  readonly commandType = 'SetActiveLayers';
  description: string;

  constructor(
    private assignments: LayerAssignment[],
    private ctx: ReplayContext,
  ) {
    this.description = assignments.length > 0 ? 'Activate Layers' : 'Clear Layers';
  }

  toPayload() {
    return { assignments: cloneLayerAssignments(this.assignments) };
  }

  execute() {
    // A `SetActivePreset` replayed just before deferred its selection write.
    settlePresetSelection();
    // Already the active list (e.g. the `layers.set` op of the same change
    // replayed first): nothing to do.
    if (sameAssignments(this.ctx.getActiveLayers?.() ?? [], this.assignments)) return;
    // The effect list comes from the replay context (see `EffectsHost`);
    // without it, replay restores channels only.
    const host = this.ctx as ReplayContext & Partial<EffectsHost>;
    applyActiveState(
      {
        savedPresets: this.ctx.savedPresets,
        flatFixtures: this.ctx.flatFixtures,
        getEffects: () => host.getEffects?.() ?? [],
        setEffects: (next) => host.setEffects?.(next),
        getSelectedPresetId: this.ctx.getSelectedPresetId,
        setSelectedPresetId: this.ctx.setSelectedPresetId,
        getActiveLayers: this.ctx.getActiveLayers,
        setActiveLayers: this.ctx.setActiveLayers,
        triggerCanvasSync: () => {},
      },
      this.ctx.getSelectedPresetId(),
      this.assignments,
    );
  }

  // Layer activation is not undoable.
  undo() {}
}

registerCommand('SetActiveLayers', (payload, ctx) => {
  return new SetActiveLayersCommand(cloneLayerAssignments(payload?.assignments), ctx);
});

// ── Update layer content ─────────────────────────────────────────────────────

/** Plain JSON copy of layer content (no aliasing between history and store). */
function cloneContent(content: LayerContent): LayerContent {
  return JSON.parse(JSON.stringify(content)) as LayerContent;
}

/**
 * Undoable, serializable change of a layer preset's `content` (plan §11:
 * "update layer" from the effect panel, "overwrite" of a layer entry).
 * `before` / `after` are full (resolved) contents; a layer variant stores
 * the written content as a new patch against its base (`writeLayerContent`),
 * a base layer as `content` — its variants keep their patches and follow.
 * Replaces the `savedPresets` array
 * and the preset object, so every cache keyed on them (`resolveActive`,
 * `resolvePreset`, `layerUsageCounts`) recomputes. The live state is not
 * re-applied: the update takes over what is already on the fixtures.
 */
export class UpdateLayerContentCommand implements SerializableCommand {
  readonly commandType = 'UpdateLayerContent';
  description: string;
  private readonly before: LayerContent;
  private readonly after: LayerContent;

  constructor(
    private presetId: string,
    before: LayerContent,
    after: LayerContent,
    private getSavedPresets: () => Preset[],
    private setSavedPresets: (presets: Preset[]) => void,
  ) {
    this.before = cloneContent(before);
    this.after = cloneContent(after);
    const name = getSavedPresets().find(p => p.id === presetId)?.name;
    this.description = name ? `Update Layer "${name}"` : 'Update Layer';
  }

  toPayload() {
    return { presetId: this.presetId, before: cloneContent(this.before), after: cloneContent(this.after) };
  }

  /** Writes `content` into a copy of the preset and replaces the array (no-op for unknown / non-layer presets). */
  private write(content: LayerContent): void {
    const presets = this.getSavedPresets();
    const i = presets.findIndex(p => p.id === this.presetId);
    if (i === -1 || !presets[i]!.layer) return;
    const next = [...presets];
    next[i] = writeLayerContent(presets[i]!, cloneContent(content), presets);
    this.setSavedPresets(next);
  }

  execute() {
    this.write(this.after);
  }

  undo() {
    this.write(this.before);
  }
}

registerCommand('UpdateLayerContent', (payload, ctx) => new UpdateLayerContentCommand(
  payload.presetId,
  payload.before,
  payload.after,
  () => ctx.savedPresets,
  ctx.setSavedPresets,
));

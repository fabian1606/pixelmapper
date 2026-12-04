import type { Command } from '../composables/use-history';
import type { Preset, PresetCategory } from '~/utils/engine/preset-types';
import type { Ref } from 'vue';
import { type SerializableCommand, type ReplayContext, registerCommand } from './serializable-command';
import { applyActivePreset } from '../composables/preset-activation';
import type { EffectsHost } from './set-effect-command';
import {
  applyLayerDelete, engineLayerDeleteHost, planLayerDelete, restoreLayerAssignments, revertLayerDelete,
  type LayerDeleteCleanup, type LayerDeleteHost,
} from './layer-delete';
// Side-effect import — registers the `SetActiveLayers` replay command.
import './layer-commands';

/**
 * Undoable command for creating a preset.
 * Undo removes the preset from the saved list; redo re-adds it.
 */
export class SavePresetCommand implements SerializableCommand {
  readonly commandType = 'SavePreset';
  description: string;

  constructor(
    private preset: Preset,
    private getSavedPresets: () => Preset[],
    private setSavedPresets: (presets: Preset[]) => void,
    private getSelectedId: () => string | null,
    private setSelectedId: (id: string | null) => void
  ) {
    this.description = `Save Preset "${preset.name}"`;
  }

  toPayload() {
    return { preset: JSON.parse(JSON.stringify(this.preset)) };
  }

  execute(silent = false) {
    const presets = [...this.getSavedPresets()];
    if (!presets.find((p) => p.id === this.preset.id)) {
      presets.push(this.preset);
      this.setSavedPresets(presets);
    }
    if (!silent) this.setSelectedId(this.preset.id);
  }

  undo() {
    const presets = [...this.getSavedPresets()];
    const idx = presets.findIndex((p) => p.id === this.preset.id);
    if (idx !== -1) {
      presets.splice(idx, 1);
      this.setSavedPresets(presets);
    }
    if (this.getSelectedId() === this.preset.id) {
      this.setSelectedId(null);
    }
  }
}

/**
 * Undoable command for deleting a preset.
 * Records the preset's position so undo can restore it in the same slot.
 */
registerCommand('SavePreset', (payload, ctx) => {
  return new SavePresetCommand(
    payload.preset,
    () => ctx.savedPresets,
    ctx.setSavedPresets,
    ctx.getSelectedPresetId,
    ctx.setSelectedPresetId,
  );
});

export class DeletePresetCommand implements SerializableCommand {
  readonly commandType = 'DeletePreset';
  description: string;
  private deletedIndex: number = -1;
  /** Layer cleanup of the last execute (undone by `undo`). */
  private cleanup: LayerDeleteCleanup | null = null;

  constructor(
    private preset: Preset,
    private getSavedPresets: () => Preset[],
    private setSavedPresets: (presets: Preset[]) => void,
    private getSelectedId: () => string | null,
    private setSelectedId: (id: string | null) => void,
    /** Fixtures + active layers; defaults to the engine store (preset-layers plan §7). */
    private layerHost: LayerDeleteHost = engineLayerDeleteHost(),
  ) {
    this.description = `Delete Preset "${preset.name}"`;
  }

  toPayload() {
    return { preset: JSON.parse(JSON.stringify(this.preset)) };
  }

  execute() {
    // A layer preset: rows that reference it get its content first, and its
    // assignments end (nothing that was visible is lost).
    this.cleanup = planLayerDelete(this.preset.id, this.getSavedPresets(), this.layerHost);
    const presets = applyLayerDelete(this.cleanup, [...this.getSavedPresets()]);
    this.deletedIndex = presets.findIndex((p) => p.id === this.preset.id);
    if (this.deletedIndex !== -1) presets.splice(this.deletedIndex, 1);
    if (this.deletedIndex !== -1 || this.cleanup.replaced.length > 0) this.setSavedPresets(presets);
    if (this.cleanup.layersAfter) this.layerHost.setActiveLayers(this.cleanup.layersAfter);
    if (this.getSelectedId() === this.preset.id) {
      this.setSelectedId(null);
    }
  }

  undo() {
    const presets = revertLayerDelete(this.cleanup, [...this.getSavedPresets()]);
    const insertAt = Math.min(this.deletedIndex !== -1 ? this.deletedIndex : presets.length, presets.length);
    presets.splice(insertAt, 0, this.preset);
    this.setSavedPresets(presets);
    if (this.cleanup?.layersAfter) {
      this.layerHost.setActiveLayers(restoreLayerAssignments(this.preset.id, this.cleanup, this.layerHost.getActiveLayers(), presets));
    }
    this.cleanup = null;
    // A layer preset was never the selected preset.
    if (!this.preset.layer) this.setSelectedId(this.preset.id);
  }
}

/**
 * Undoable command for overwriting a preset.
 * Saves the old categories before overwriting to allow undoing.
 */
registerCommand('DeletePreset', (payload, ctx) => {
  return new DeletePresetCommand(
    payload.preset,
    () => ctx.savedPresets,
    ctx.setSavedPresets,
    ctx.getSelectedPresetId,
    ctx.setSelectedPresetId,
    {
      getFixtures: () => ctx.flatFixtures,
      getActiveLayers: () => ctx.getActiveLayers?.() ?? [],
      setActiveLayers: (next) => ctx.setActiveLayers?.(next),
    },
  );
});

export class OverwritePresetCommand implements SerializableCommand {
  readonly commandType = 'OverwritePreset';
  description: string;
  private readonly oldCategories: PresetCategory[];
  private readonly newCategories: PresetCategory[];

  constructor(
    private presetId: string,
    private presetName: string,
    private oldCats: PresetCategory[],
    private newCats: PresetCategory[],
    private getSavedPresets: () => Preset[],
    private setSavedPresets: (presets: Preset[]) => void
  ) {
    this.description = `Overwrite Preset "${presetName}"`;
    // Deep clone to ensure no references are mutually updated
    this.oldCategories = JSON.parse(JSON.stringify(oldCats));
    this.newCategories = JSON.parse(JSON.stringify(newCats));
  }

  toPayload() {
    return {
      presetId: this.presetId,
      presetName: this.presetName,
      oldCats: this.oldCategories,
      newCats: this.newCategories,
    };
  }

  execute() {
    const presets = [...this.getSavedPresets()];
    const preset = presets.find((p) => p.id === this.presetId);
    if (preset) {
      preset.categories = JSON.parse(JSON.stringify(this.newCategories));
      this.setSavedPresets(presets);
    }
  }

  undo() {
    const presets = [...this.getSavedPresets()];
    const preset = presets.find((p) => p.id === this.presetId);
    if (preset) {
      preset.categories = JSON.parse(JSON.stringify(this.oldCategories));
      this.setSavedPresets(presets);
    }
  }
}

registerCommand('OverwritePreset', (payload, ctx) => {
  return new OverwritePresetCommand(
    payload.presetId,
    payload.presetName,
    payload.oldCats,
    payload.newCats,
    () => ctx.savedPresets,
    ctx.setSavedPresets,
  );
});

/**
 * Replay-only command for "active preset changed". Persisted to the change tail
 * by `setActivePreset` (not via the undo stack — preset activation is
 * deliberately not undoable). On project load it re-runs the full activation so
 * the restored fixture state matches the persisted `selectedPresetId`.
 */
export class SetActivePresetCommand implements SerializableCommand {
  readonly commandType = 'SetActivePreset';
  description: string;

  constructor(
    private presetId: string | null,
    private ctx: ReplayContext,
  ) {
    this.description = presetId ? 'Activate Preset' : 'Deactivate Preset';
  }

  toPayload() {
    return { presetId: this.presetId };
  }

  execute() {
    // The effect list comes from the replay context once the engine store
    // provides it (`getEffects` / `setEffects`, see `EffectsHost`); without
    // it, replay restores channels only.
    const host = this.ctx as ReplayContext & Partial<EffectsHost>;
    applyActivePreset(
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
      this.presetId,
    );
  }

  // Preset activation is not undoable.
  undo() {}
}

registerCommand('SetActivePreset', (payload, ctx) => {
  return new SetActivePresetCommand(payload.presetId ?? null, ctx);
});

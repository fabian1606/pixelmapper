/**
 * Undoable "save layer preset" (preset-layers plan §4.2, the `+` of a
 * Layers section and "Save as variant" of a layer).
 *
 * Unlike `SavePresetCommand` it never touches `selectedPresetId`: a layer is
 * not an active preset, and replaying a `SavePreset` change on load would
 * select it. Registered for replay like the other preset commands (the
 * module is loaded with the presets panel, as `preset-commands.ts` is).
 */
import type { Preset } from '~/utils/engine/preset-types';
import { type SerializableCommand, registerCommand } from '~/components/engine/commands/serializable-command';

/** Command type key in the change log. */
export const SAVE_LAYER_PRESET_COMMAND_TYPE = 'SaveLayerPreset';

/** Adds one layer preset to the saved list; undo removes it again. */
export class SaveLayerPresetCommand implements SerializableCommand {
  readonly commandType = SAVE_LAYER_PRESET_COMMAND_TYPE;
  description: string;

  /**
   * @param preset the new layer preset (`layer` + `content` set)
   * @param getSavedPresets current preset list
   * @param setSavedPresets replaces the preset list
   * @param afterUndo local-only hook after undo (e.g. drop the layer's
   *   assignments); not serialized
   */
  constructor(
    private preset: Preset,
    private getSavedPresets: () => Preset[],
    private setSavedPresets: (presets: Preset[]) => void,
    private afterUndo?: (presetId: string) => void,
  ) {
    this.description = `Save Layer "${preset.name}"`;
  }

  /** Plain JSON copy of the preset. */
  toPayload() {
    return { preset: JSON.parse(JSON.stringify(this.preset)) };
  }

  /** Appends the preset unless it is already there (idempotent replay). */
  execute() {
    const presets = [...this.getSavedPresets()];
    if (presets.some(p => p.id === this.preset.id)) return;
    presets.push(this.preset);
    this.setSavedPresets(presets);
  }

  /** Removes the preset, then runs the local hook. */
  undo() {
    const presets = [...this.getSavedPresets()];
    const idx = presets.findIndex(p => p.id === this.preset.id);
    if (idx !== -1) {
      presets.splice(idx, 1);
      this.setSavedPresets(presets);
    }
    this.afterUndo?.(this.preset.id);
  }
}

registerCommand(SAVE_LAYER_PRESET_COMMAND_TYPE, (payload, ctx) => new SaveLayerPresetCommand(
  payload.preset,
  () => ctx.savedPresets,
  ctx.setSavedPresets,
));

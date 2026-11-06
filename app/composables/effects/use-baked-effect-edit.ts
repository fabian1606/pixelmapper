/**
 * Effect edits that change baked step values (effect-editor plan §4.6,
 * Phase 5 undo note in `app/utils/effects/gradient.ts`): creating a step
 * gradient, deleting its second-to-last stop or "Make solid".
 *
 * The edit is one undo step covering both sides:
 * - the `SetEffect` (with a split/create of the shown effect, like
 *   `useActiveEffect().update`), whose execution re-bakes the gradients into
 *   the chasers (engine store `bakeEffectGradients`), and
 * - a channel snapshot (`SetChannelValuesCommand`) of the category channels
 *   of the panel's fixtures, captured after the bake and after writing the
 *   solid values a removed gradient leaves behind (`writeStepValues`).
 *
 * Grouped in a `CompositeCommand` (undo = channels back, then the effect),
 * recorded with `applied: true` so nothing runs twice. Edits that only move
 * a line or a stop keep using `useActiveEffect().update` / `preview`: the
 * bake follows the effect deterministically.
 */
import { useEngineStore } from '~/stores/engine-store';
import { useEffectEditorStore } from '~/stores/effect-editor-store';
import { useCanvasViewStore } from '~/stores/canvas-view-store';
import { useHistory } from '~/components/engine/composables/use-history';
import { CompositeCommand } from '~/components/engine/commands/composite-command';
import { buildEffectEditCommand } from '~/components/engine/commands/set-effect-command';
import { SetChannelValuesCommand, createSnapshot } from '~/components/engine/commands/set-channel-values-command';
import type { ChannelSnapshot, SnapshotMap } from '~/components/engine/commands/set-channel-values-command';
import { resolveEffectForEdit } from '~/utils/effects/effect-identity';
import { cloneEffect } from '~/utils/effects/defaults';
import { writeStepValues } from '~/utils/effects/gradient';
import type { Effect, StopValues } from '~/utils/effects/types';
import { extractTabChannelFilter } from '~/utils/engine/composables/use-category-sync';
import { editChanges } from './active-effect-core';

/** Result of a baked edit's mutator. */
export interface BakedEditResult {
  /** The edited effect. */
  effect: Effect;
  /** Values to write into a step that became solid again (`SolidResult.solid`). */
  solid?: { stepIndex: number; values: StopValues; fixtureIds?: readonly (string | number)[] } | null;
}

/** Public API. */
export interface BakedEffectEdit {
  /**
   * Runs `mutator` on the effect to edit (split/created on the first edit)
   * and records the effect change plus the resulting step values as one undo
   * step. False when nothing changed or the panel shows no category.
   */
  commit(mutator: (effect: Effect) => BakedEditResult, description: string): boolean;
}

export function useBakedEffectEdit(): BakedEffectEdit {
  const engineStore = useEngineStore();
  const editor = useEffectEditorStore();

  function commit(mutator: (effect: Effect) => BakedEditResult, description: string): boolean {
    const category = editor.panelCategory;
    const fixtures = editor.panelFixtures;
    if (!category || fixtures.length === 0) return false;
    const fixtureIds = fixtures.map(f => f.id);

    // Gradients live on the steps layer's effect.
    // A new steps effect takes the current canvas face (its gradient lines are drawn there).
    const res = resolveEffectForEdit(engineStore.effects, category, 'steps', fixtureIds, { view: useCanvasViewStore().face });
    if (!res) return false;
    const out = mutator(cloneEffect(res.effect));
    const changes = editChanges(res, out.effect);
    const effectCmd = buildEffectEditCommand(engineStore.effectsHost, changes, description);
    if (!effectCmd && !out.solid) return false;

    // Channel snapshot "before" of every category channel of the edited fixtures.
    const filter = extractTabChannelFilter({ activeTab: category });
    const map: SnapshotMap = new Map();
    for (const fixture of fixtures) {
      fixture.channels.forEach((ch, channelIndex) => {
        if (filter(ch.type, ch.role)) map.set({ fixture, channelIndex }, { before: createSnapshot(ch), after: null as unknown as ChannelSnapshot });
      });
    }

    // Apply: the effect (re-bakes), then the solid values a removed gradient leaves.
    effectCmd?.execute();
    if (out.solid) {
      writeStepValues(fixtures, out.solid.fixtureIds ?? fixtureIds, category, out.solid.stepIndex, out.solid.values);
      engineStore.markChannelsDirty();
    }

    // Snapshot "after"; only changed channels make a channel command worth it.
    let channelsChanged = false;
    for (const [ref, state] of map) {
      const ch = ref.fixture.channels[ref.channelIndex];
      if (!ch) continue;
      state.after = createSnapshot(ch);
      if (JSON.stringify(state.before.chaserConfig) !== JSON.stringify(state.after.chaserConfig)) channelsChanged = true;
    }
    const children = [
      ...(effectCmd ? [effectCmd] : []),
      ...(channelsChanged ? [new SetChannelValuesCommand(map, description)] : []),
    ];
    if (children.length === 0) return false;
    const cmd = children.length === 1 ? children[0]! : new CompositeCommand(children, description);
    useHistory().execute(cmd, { applied: true });
    return true;
  }

  return { commit };
}

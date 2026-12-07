/**
 * Steps edits from the timeline (rules 25, 28, 29; plan D6).
 *
 * Steps live on the channels (`ChannelChaserConfig`). `step-edits.ts`
 * returns one patch per chaser; this helper applies it to every chaser of
 * the edited category's channels, live during a drag, and commits the whole
 * action as one `SetChannelValuesCommand` (rule 30) — the same history path
 * the panel's step list uses (`use-chaser-history.ts`). Esc restores the
 * drag-start snapshot (rule 7).
 *
 * Steps edits that also change the effect (step gradients, plan §4.6:
 * insert/delete shift them with `shiftGradientSteps`) pass an effect mutator: the commit is then ONE `CompositeCommand` of
 * `SetEffect` + the channel snapshot, captured after the gradient bake.
 */
import { useEngineStore } from '~/stores/engine-store';
import { useHistory } from '~/components/engine/composables/use-history';
import type { Command } from '~/components/engine/composables/use-history';
import { CompositeCommand } from '~/components/engine/commands/composite-command';
import { buildEffectEditCommand } from '~/components/engine/commands/set-effect-command';
import { SetChannelValuesCommand, createSnapshot } from '~/components/engine/commands/set-channel-values-command';
import type { ChannelSnapshot, SnapshotMap } from '~/components/engine/commands/set-channel-values-command';
import { extractTabChannelFilter, syncCategoryBeforeEdit } from '~/utils/engine/composables/use-category-sync';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { ChannelChaserConfig } from '~/utils/engine/types';
import { cloneEffect } from '~/utils/effects/defaults';
import type { ChaserPatch } from '~/utils/effects/step-edits';
import type { Effect } from '~/utils/effects/types';

/** Patch factory: the patch may depend on the chaser (values differ per channel). */
export type StepPatchFactory = (chaser: ChannelChaserConfig) => ChaserPatch | null;

/** Effect edit committed together with a steps edit (step gradients). */
export type StepEffectMutator = (effect: Effect) => Effect;

/** Steps port of the timeline. */
export interface TimelineStepsPort {
  /** Applies a patch live (drag frame); the first call captures the drag-start snapshot. */
  preview(patch: StepPatchFactory): void;
  /**
   * Applies `patch` (if given) and commits everything since the snapshot as
   * one undo step; with `effectEdit` (and a shown effect) the effect change
   * is part of the same step.
   */
  commit(description: string, patch?: StepPatchFactory, effectEdit?: StepEffectMutator): void;
  /** Restores the drag-start snapshot (Esc) without a history entry. */
  cancel(): void;
}

/** Pads `stepValues` so every step index has a value (like the panel's step list). */
function padValues(chaser: ChannelChaserConfig): void {
  while (chaser.stepValues.length < chaser.stepsCount) {
    chaser.stepValues.push(chaser.stepValues[chaser.stepValues.length - 1] ?? 0);
  }
}

/**
 * Steps port for the channels of `category` on `fixtures()`. Edits apply to
 * every matching channel; the category is synced first like the panel does.
 */
export function useTimelineSteps(
  fixtures: () => Fixture[],
  category: () => string | null,
  /** The shown effect (step gradients follow steps edits); null = none. */
  effect: () => Effect | null = () => null,
): TimelineStepsPort {
  const engineStore = useEngineStore();
  const history = useHistory();
  /** Drag-start snapshot of every matching channel (null = no edit running). */
  let snapshot: SnapshotMap | null = null;
  /** Chasers right after the category sync: every preview frame starts here. */
  let base: Map<object, string> = new Map();

  /** Calls `fn` for every channel of the category. */
  function eachChannel(fn: (fixture: Fixture, index: number) => void): void {
    const cat = category();
    if (!cat) return;
    const filter = extractTabChannelFilter({ activeTab: cat });
    for (const f of fixtures()) {
      f.channels.forEach((c, i) => {
        if (filter(c.type, c.role)) fn(f, i);
      });
    }
  }

  /** Captures the snapshot (once per action) after syncing the category. */
  function begin(): SnapshotMap {
    if (snapshot) return snapshot;
    const map: SnapshotMap = new Map();
    eachChannel((fixture, channelIndex) => {
      const ch = fixture.channels[channelIndex]!;
      map.set({ fixture, channelIndex }, { before: createSnapshot(ch), after: null as unknown as ChannelSnapshot });
    });
    const cat = category();
    if (cat) syncCategoryBeforeEdit(fixtures(), extractTabChannelFilter({ activeTab: cat }) as never, engineStore.engine, 'steps');
    base = new Map();
    for (const ref of map.keys()) {
      const ch = ref.fixture.channels[ref.channelIndex];
      if (ch) base.set(ref, JSON.stringify(ch.chaserConfig));
    }
    snapshot = map;
    return map;
  }

  /** Puts every chaser back to `json` (drops keys the stored state lacks). */
  function assignChaser(chaser: ChannelChaserConfig, json: string): void {
    const next = JSON.parse(json) as ChannelChaserConfig;
    if (!('stepLengths' in next)) delete chaser.stepLengths;
    Object.assign(chaser, next);
  }

  /** Back to the synced drag-start state (start of every preview frame). */
  function resetToBase(map: SnapshotMap): void {
    for (const ref of map.keys()) {
      const ch = ref.fixture.channels[ref.channelIndex];
      const json = base.get(ref);
      if (ch && json) assignChaser(ch.chaserConfig, json);
    }
  }

  /**
   * Fixtures an edit may have written: the category's fixtures (patch, the
   * category sync in `begin`) plus the snapshot's (reset / restore). Sync hint.
   */
  function touchedFixtures(map: SnapshotMap | null): Set<Fixture> {
    const out = new Set<Fixture>(fixtures());
    if (map) for (const ref of map.keys()) out.add(ref.fixture);
    return out;
  }

  /** Applies a patch to every channel of the category (from its current state). */
  function apply(patch: StepPatchFactory): void {
    eachChannel((fixture, i) => {
      const chaser = fixture.channels[i]!.chaserConfig;
      const p = patch(chaser);
      if (!p) return;
      Object.assign(chaser, p);
      padValues(chaser);
    });
    engineStore.markChannelsDirty(touchedFixtures(snapshot));
  }

  /**
   * Applies `edit` to the shown effect now (bakes its gradients) and returns
   * the `SetEffect` command for the history, or null when nothing changed.
   */
  function executeEffectEdit(edit: StepEffectMutator, description: string): Command | null {
    const before = effect();
    if (!before) return null;
    const after = edit(cloneEffect(before));
    if (JSON.stringify(after) === JSON.stringify(before)) return null;
    const cmd = buildEffectEditCommand(engineStore.effectsHost, [{ effectId: before.id, before, after }], description);
    cmd?.execute();
    return cmd;
  }

  /** Restores the snapshot's `before` state (pre-sync, Esc). */
  function restore(map: SnapshotMap): void {
    for (const [ref, state] of map) {
      const ch = ref.fixture.channels[ref.channelIndex];
      if (ch && state.before.chaserConfig) assignChaser(ch.chaserConfig, JSON.stringify(state.before.chaserConfig));
    }
    engineStore.markChannelsDirty(touchedFixtures(map));
  }

  return {
    preview(patch) {
      const map = begin();
      // Every frame recomputes from the drag start (patches are absolute).
      resetToBase(map);
      apply(patch);
    },
    commit(description, patch, effectEdit) {
      const map = begin();
      if (patch) {
        resetToBase(map);
        apply(patch);
      }
      snapshot = null;
      // The effect edit runs now, so the bake of the remaining gradients
      // lands in the channels' `after` snapshot.
      const effectCmd = effectEdit ? executeEffectEdit(effectEdit, description) : null;
      let changed = false;
      for (const [ref, state] of map) {
        const ch = ref.fixture.channels[ref.channelIndex];
        if (!ch) continue;
        state.after = createSnapshot(ch);
        if (JSON.stringify(state.before.chaserConfig) !== JSON.stringify(state.after.chaserConfig)) changed = true;
      }
      // The commands re-apply `after` (already applied): one undo step.
      const channelsCmd = changed ? new SetChannelValuesCommand(map, description) : null;
      const cmds = [effectCmd, channelsCmd].filter((c): c is Command => !!c);
      if (cmds.length === 1) history.execute(cmds[0]!);
      else if (cmds.length > 1) history.execute(new CompositeCommand(cmds, description));
    },
    cancel() {
      if (!snapshot) return;
      restore(snapshot);
      snapshot = null;
    },
  };
}

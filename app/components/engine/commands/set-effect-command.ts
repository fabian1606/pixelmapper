/**
 * Snapshot command for one effect (effect-editor plan §4.1, Phase 1 item 3).
 *
 * `before`/`after` are full copies of the effect; `null` means "does not
 * exist", so the same command creates (`before = null`), edits and deletes
 * (`after = null`). Split/create flows group several of these into one
 * `CompositeCommand` (see `buildEffectEditCommand`).
 *
 * Continuous drags coalesce like `SetFixtureKindConfig`: the caller previews
 * the dragged value without history (`engineStore.previewEffect`) and
 * executes a single `SetEffectCommand` on release with the drag-start
 * snapshot as `before`.
 *
 * Replay needs the live effect list, so the factory is registered in
 * `engine-store.ts` (like `SetModifiers`) to avoid a circular import.
 */
import type { Command } from '../composables/use-history';
import { CompositeCommand } from './composite-command';
import type { SerializableCommand } from './serializable-command';
import { cloneEffect } from '~/utils/effects/defaults';
import { applyEffectSnapshot } from '~/utils/effects/effect-list';
import type { EffectChange } from '~/utils/effects/effect-identity';
import type { Effect } from '~/utils/effects/types';

/** Command type key (persisted in the change log). */
export const SET_EFFECT_COMMAND_TYPE = 'SetEffect';

/** Read/write access to the project's effect list (implemented by the engine store). */
export interface EffectsHost {
  getEffects(): readonly Effect[];
  setEffects(next: Effect[]): void;
}

/** Persisted payload of `SetEffect`. */
export interface SetEffectPayload {
  effectId: string;
  before: Effect | null;
  after: Effect | null;
  description?: string;
}

/** Creates, replaces or deletes one effect as one undoable step. */
export class SetEffectCommand implements SerializableCommand {
  /**
   * No fixture's engine fields (placement, patch, channels) change: the
   * engine store's sync only re-checks the fixture list (see `touchedFixturesOf`).
   */
  touchedFixtures(): [] {
    return [];
  }

  readonly commandType = SET_EFFECT_COMMAND_TYPE;
  private readonly before: Effect | null;
  private readonly after: Effect | null;

  constructor(
    private readonly host: EffectsHost,
    readonly effectId: string,
    before: Effect | null,
    after: Effect | null,
    public description: string = 'Edit Effect',
  ) {
    // Snapshots are copied once so later edits of the live objects never leak in.
    this.before = before ? cloneEffect(before) : null;
    this.after = after ? cloneEffect(after) : null;
  }

  execute() { this.apply(this.after); }
  undo() { this.apply(this.before); }

  toPayload(): SetEffectPayload {
    return {
      effectId: this.effectId,
      before: this.before ? cloneEffect(this.before) : null,
      after: this.after ? cloneEffect(this.after) : null,
      description: this.description,
    };
  }

  /** Writes a snapshot into the host list (null removes the effect). */
  private apply(snapshot: Effect | null) {
    this.host.setEffects(applyEffectSnapshot(this.host.getEffects(), this.effectId, snapshot));
  }
}

/** Recreates a `SetEffectCommand` from its persisted payload. */
export function setEffectCommandFromPayload(host: EffectsHost, payload: Partial<SetEffectPayload>): SetEffectCommand {
  return new SetEffectCommand(
    host,
    String(payload.effectId ?? payload.after?.id ?? payload.before?.id ?? ''),
    payload.before ?? null,
    payload.after ?? null,
    payload.description ?? 'Edit Effect',
  );
}

/**
 * Turns the changes of an edit (from `effect-identity.ts`) into one command:
 * a single `SetEffect` when only one effect changes, otherwise a composite
 * (split/create = one undo step together with the edit, plan §2.2).
 */
export function buildEffectEditCommand(
  host: EffectsHost,
  changes: readonly EffectChange[],
  description = 'Edit Effect',
): Command | null {
  const commands = changes.map(c => new SetEffectCommand(host, c.effectId, c.before, c.after, description));
  if (commands.length === 0) return null;
  if (commands.length === 1) return commands[0]!;
  return new CompositeCommand(commands, description);
}

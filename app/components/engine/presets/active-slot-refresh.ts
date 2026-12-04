/**
 * Shows a change to a stored preset or layer right away when it is part of
 * the active state (slot menu of an expanded preset, "Update layer" of the
 * effect panel's change bar).
 *
 * `OverwritePresetCommand` / `UpdateLayerContentCommand` only replace the
 * stored data; the fixtures keep what the last activation put there. The
 * normal activation path (`applyActiveState`) does nothing for an unchanged
 * preset id + assignment list, so this re-runs the same transition steps
 * (stop previous composite, apply next composite, one effect write, one
 * canvas sync) restricted to the rows of the changed slot. Restricting keeps
 * unsaved changes in other slots: re-applying the whole composite would
 * overwrite them.
 *
 * Runs on click / undo only, never in a computed (plan §10).
 */
import type { Command } from '~/components/engine/composables/use-history';
import type { Preset } from '~/utils/engine/preset-types';
import type { LayerFixtureId, LayerSlot } from '~/utils/layers/types';
import type { SerializableCommand } from '~/components/engine/commands/serializable-command';
import { compositeOf } from '~/components/engine/composables/preset-transition';
import { engineActivationContext } from '~/components/engine/composables/preset-activation';
import { applyPreset, stopPreset } from '~/components/engine/composables/preset-apply';
import { rowInSlot } from '~/components/engine/composables/preset-slots';

// ── Scope ────────────────────────────────────────────────────────────────────

/** The part of the active state a change can touch. */
export interface SlotScope {
  /** One slot, or several (a multi-category layer fills one slot per part). */
  slot: LayerSlot | readonly LayerSlot[];
  /** Only rows touching these fixtures; all fixtures of the slot when omitted. */
  fixtureIds?: readonly LayerFixtureId[];
}

/**
 * The rows of `composite` inside `scope`, as a preset of their own (null
 * when there are none). The categories array is a copy, so a later in-place
 * replacement of the stored preset's `categories` does not reach it.
 */
export function slotPart(composite: Preset | null, scope: SlotScope): Preset | null {
  if (!composite) return null;
  const ids = scope.fixtureIds ? new Set(scope.fixtureIds.map(String)) : null;
  const slots: readonly LayerSlot[] = Array.isArray(scope.slot) ? scope.slot : [scope.slot as LayerSlot];
  const categories = composite.categories.filter(row =>
    slots.some(slot => rowInSlot(row, slot)) && (!ids || row.fixtureIds.some(id => ids.has(String(id)))),
  );
  return categories.length > 0 ? { ...composite, categories } : null;
}

// ── Refresh ──────────────────────────────────────────────────────────────────

/**
 * Runs `mutate` (a change of the stored presets) and re-applies the active
 * composite inside `scope`: what the slot showed before is stopped, what it
 * resolves to now is applied. With `mutate` a no-op this restores the slot
 * to the composite ("Discard changes").
 */
export function refreshActiveSlot(scope: SlotScope, mutate: () => void = () => {}): void {
  const before = engineActivationContext();
  const presetId = before.getSelectedPresetId();
  const prev = slotPart(compositeOf(before, presetId, before.getActiveLayers?.() ?? []), scope);

  mutate();

  // Fresh context: `mutate` replaced the preset list.
  const ctx = engineActivationContext();
  const next = slotPart(compositeOf(ctx, presetId, ctx.getActiveLayers?.() ?? []), scope);
  if (!prev && !next) return;
  let effects = ctx.getEffects();
  if (prev) effects = stopPreset(prev, ctx.flatFixtures, effects);
  if (next) effects = applyPreset(next, ctx.flatFixtures, effects);
  // One effect write and one flush, as in the activation transition.
  if (effects !== ctx.getEffects()) ctx.setEffects([...effects]);
  ctx.triggerCanvasSync();
}

// ── Command wrapper ──────────────────────────────────────────────────────────

/**
 * Wraps a preset / layer command so execute and undo refresh the active slot
 * when `affectsActive()` says the change is visible right now. Persists as
 * the inner command (same type and payload): replay restores the stored
 * data, and the persisted active state re-applies on load.
 */
export class ActiveSlotRefreshCommand implements SerializableCommand {
  readonly commandType: string;
  description: string;

  constructor(
    private inner: SerializableCommand,
    private scope: SlotScope,
    private affectsActive: () => boolean,
  ) {
    this.commandType = inner.commandType;
    this.description = inner.description;
  }

  /** The inner command's payload (replayed as the inner command). */
  toPayload() {
    return this.inner.toPayload();
  }

  execute() {
    this.run(() => this.inner.execute());
  }

  undo() {
    this.run(() => this.inner.undo());
  }

  /** Runs `fn` inside a refresh when the active state shows the change. */
  private run(fn: () => void) {
    if (this.affectsActive()) refreshActiveSlot(this.scope, fn);
    else fn();
  }
}

/** Wraps `inner` (see `ActiveSlotRefreshCommand`). */
export function withActiveSlotRefresh(inner: SerializableCommand, scope: SlotScope, affectsActive: () => boolean): Command {
  return new ActiveSlotRefreshCommand(inner, scope, affectsActive);
}

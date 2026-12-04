import { persistChange } from './use-history';
import { applyActivePreset, applyActiveState, compositeOf, layersUnderPreset, settlePresetSelection, type PresetActivationContext } from './preset-transition';
import { layerOverlay } from './layer-overlay';
import { NO_LAYERS } from './preset-stack';
import { applyPreset as _applyPreset, stopPreset as _stopPreset } from './preset-apply';
import { useEngineStore } from '~/stores/engine-store';
import { useLiveBusStore } from '~/stores/live-bus-store';
import { forgetColorOverride } from '~/composables/live-ops/color-override-ops';

// The transition core lives in `preset-transition.ts`; re-exported for
// existing importers (replay command, tests).
export { applyActivePreset, applyActiveState, type PresetActivationContext } from './preset-transition';

/** Activation context over the engine store (presets, fixtures, effects, layers). */
export function engineActivationContext(): PresetActivationContext {
  const engineStore = useEngineStore();
  return {
    savedPresets: engineStore.savedPresets,
    flatFixtures: engineStore.flatFixtures,
    getEffects: () => engineStore.effects,
    setEffects: (next) => engineStore.setEffects(next),
    getSelectedPresetId: () => engineStore.selectedPresetId,
    setSelectedPresetId: (id) => { engineStore.selectedPresetId = id; },
    getActiveLayers: () => engineStore.activeLayers,
    setActiveLayers: (next) => { engineStore.activeLayers = next; },
    triggerCanvasSync: () => engineStore.triggerCanvasSync(),
  };
}

export interface SetActivePresetOptions {
  /** Broadcast `preset.set` (or `layers.set`) to other clients. Default true. */
  broadcast?: boolean;
  /** Persist as a `SetActivePreset` (or `SetActiveLayers`) change so it survives reload. Default true. */
  persist?: boolean;
}

/**
 * THE entry point for activating / deactivating a preset. Every UI surface
 * (design sidebar, live buttons, controller twins, section members) and the
 * `preset.set` live op funnels through here, so `selectedPresetId` stays a
 * consistent single source of truth and the change syncs + persists.
 * Assignments in the slots the preset fills are cleared on the way; replay
 * and remote clients recompute that from the same state.
 */
export function setActivePreset(presetId: string | null, opts: SetActivePresetOptions = {}): void {
  // Held live layers (rare): the preset clears the filled slots of the
  // lasting assignments under them, the held ones stay on top, and the
  // resulting look goes out with the broadcast (see `layer-overlay.ts`).
  const overlay = layerOverlay();
  let look: { presetId: string | null; assignments?: unknown[] } = { presetId };
  if (overlay) {
    const ctx = engineActivationContext();
    const base = layersUnderPreset(ctx, presetId, overlay.base());
    overlay.setBase(base);
    const assignments = overlay.compose(base);
    applyActiveState(ctx, presetId, assignments);
    look = { presetId, assignments: assignments.map(a => ({ presetId: a.presetId, fixtureIds: [...a.fixtureIds] })) };
  } else {
    applyActivePreset(engineActivationContext(), presetId);
  }

  const liveBus = useLiveBusStore();
  const fromRemote = liveBus.isApplyingRemote();

  // Broadcast und Persistierung in den nächsten Microtask schieben, damit der
  // synchrone Klick-Pfad nichts mehr außer dem Engine-Flush macht.
  queueMicrotask(() => {
    if (opts.broadcast !== false && !fromRemote) {
      liveBus.dispatch('preset.set', look);
    }
    if (opts.persist !== false && !fromRemote) {
      persistChange('SetActivePreset', { presetId });
    }
  });
}

/** Activate the preset, or deactivate it if it is already the active one. */
export function toggleActivePreset(presetId: string): void {
  settlePresetSelection();
  const engineStore = useEngineStore();
  setActivePreset(engineStore.selectedPresetId === presetId ? null : presetId);
}

// ─── Flash stack (press-and-hold) ────────────────────────────────────────────

/**
 * Composite rendered for a flash-stack entry or the base: the base preset
 * with the active assignments, a flash preset with the assignments in the
 * slots it does not fill (a flash wins over layers, like an activation).
 */
function flashComposite(ctx: PresetActivationContext, presetId: string | null) {
  const layers = ctx.getActiveLayers?.() ?? NO_LAYERS;
  const under = presetId === ctx.getSelectedPresetId() ? layers : layersUnderPreset(ctx, presetId, layers);
  return compositeOf(ctx, presetId, under);
}

/** Stop the composite of prevId and apply the one of nextId without touching selectedPresetId. */
function _transitionFlash(prevId: string | null, nextId: string | null): void {
  const ctx = engineActivationContext();
  let effects = ctx.getEffects();
  if (prevId !== nextId) {
    const prev = flashComposite(ctx, prevId);
    if (prev) effects = _stopPreset(prev, ctx.flatFixtures, effects);
  }
  if (nextId) forgetColorOverride(nextId);
  const next = flashComposite(ctx, nextId);
  if (next) effects = _applyPreset(next, ctx.flatFixtures, effects);
  // One write for the whole transition (one packet rebuild).
  if (effects !== ctx.getEffects()) ctx.setEffects([...effects]);
  ctx.triggerCanvasSync();
}

/** Push a flash preset onto the hold-stack (button pressed). */
export function pressFlashPreset(key: string, presetId: string): void {
  settlePresetSelection();
  const engineStore = useEngineStore();
  const stack = engineStore.flashStack;
  if (stack.some(e => e.key === key)) return;
  const prevEffective = stack.at(-1)?.presetId ?? engineStore.selectedPresetId;
  engineStore.flashStack = [...stack, { key, presetId }];
  if (prevEffective !== presetId) _transitionFlash(prevEffective, presetId);
  const liveBus = useLiveBusStore();
  const fromRemote = liveBus.isApplyingRemote();
  queueMicrotask(() => {
    if (!fromRemote) liveBus.dispatch('flash.press', { key, presetId });
  });
}

/** Remove a flash entry from the hold-stack (button released). */
export function releaseFlashPreset(key: string): void {
  settlePresetSelection();
  const engineStore = useEngineStore();
  const stack = engineStore.flashStack;
  const idx = stack.findIndex(e => e.key === key);
  if (idx === -1) return;
  const wasTop = idx === stack.length - 1;
  const prevPresetId = stack[idx]!.presetId;
  const next = stack.filter((_, i) => i !== idx);
  engineStore.flashStack = next;
  if (wasTop) {
    const newEffective = next.at(-1)?.presetId ?? engineStore.selectedPresetId;
    _transitionFlash(prevPresetId, newEffective);
  }
  const liveBus = useLiveBusStore();
  const fromRemote = liveBus.isApplyingRemote();
  queueMicrotask(() => {
    if (!fromRemote) liveBus.dispatch('flash.release', { key });
  });
}

/**
 * "Stop all": overwrites (blackout / strobe / blind), flashes, the active
 * preset and the active layers end together and only one frame is output.
 * Ending the overwrites first on their own would briefly show the restored
 * look before the preset stops — a visible flash right after a held blackout.
 * Persists "no active preset" and "no layers"; broadcasting is up to the caller.
 */
export function stopEverything(opts: { fromRemote?: boolean } = {}): void {
  // A preset activated earlier in this tick is the one to stop.
  settlePresetSelection();
  const engineStore = useEngineStore();
  const ctx = engineActivationContext();
  // Back to the look under the overwrites, without output yet.
  engineStore.clearOverwriteStack({ flush: false });
  const ids = new Set([engineStore.flashStack.at(-1)?.presetId ?? null, engineStore.selectedPresetId]);
  const hadLayers = engineStore.activeLayers.length > 0;
  engineStore.flashStack = [];
  let effects = ctx.getEffects();
  for (const id of ids) {
    const composite = flashComposite(ctx, id);
    if (composite) effects = _stopPreset(composite, ctx.flatFixtures, effects);
    forgetColorOverride(id);
  }
  if (effects !== ctx.getEffects()) ctx.setEffects([...effects]);
  ctx.setSelectedPresetId(null);
  if (hadLayers) ctx.setActiveLayers?.([]);
  // The single frame: everything stopped.
  ctx.triggerCanvasSync();
  if (!opts.fromRemote) {
    queueMicrotask(() => {
      persistChange('SetActivePreset', { presetId: null });
      if (hadLayers) persistChange('SetActiveLayers', { assignments: [] });
    });
  }
}

/** Clear entire flash stack and restore the base preset (e.g. on page switch). */
export function clearFlashStack(): void {
  settlePresetSelection();
  const engineStore = useEngineStore();
  const stack = engineStore.flashStack;
  if (stack.length === 0) return;
  const prevEffective = stack.at(-1)!.presetId;
  engineStore.flashStack = [];
  const base = engineStore.selectedPresetId;
  if (prevEffective !== base) _transitionFlash(prevEffective, base);
}

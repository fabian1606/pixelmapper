import type { Fixture } from '~/utils/engine/core/fixture';
import type { Effect } from '~/utils/effects/types';
import type { Preset } from '~/utils/engine/preset-types';
import { applyPreset as _applyPreset, stopPreset as _stopPreset } from './preset-apply';
import { resolvePreset } from './preset-resolve';
import { persistChange } from './use-history';
import { useEngineStore } from '~/stores/engine-store';
import { useLiveBusStore } from '~/stores/live-bus-store';
import { forgetColorOverride } from '~/composables/live-ops/color-override-ops';
import { mark, measure, trace } from '~/utils/perf';

/**
 * The minimal slice of state preset activation operates on. Both the live
 * engine store and the project-load ReplayContext can satisfy this, which keeps
 * the core transition logic in one place.
 */
export interface PresetActivationContext {
  savedPresets: Preset[];
  flatFixtures: Fixture[];
  /** The project's effect list (read before each transition). */
  getEffects: () => readonly Effect[];
  /** Replaces the effect list (no history; the engine store rebuilds its packet). */
  setEffects: (next: Effect[]) => void;
  getSelectedPresetId: () => string | null;
  setSelectedPresetId: (id: string | null) => void;
  triggerCanvasSync: () => void;
}

/**
 * Canonical preset transition: stop the currently-active preset (when switching
 * away from it), apply the target preset (or none), and update
 * `selectedPresetId` — the single source of truth for "which preset is active".
 * Pure with respect to side channels: no broadcast, no persistence.
 */
export function applyActivePreset(ctx: PresetActivationContext, presetId: string | null): void {
  mark('preset.start');
  const presets = ctx.savedPresets;
  const current = ctx.getSelectedPresetId();

  // Stop and apply chain on one effect list; it is written once below, so
  // the engine store rebuilds its effect packet only once per transition.
  let effects = ctx.getEffects();
  if (current && current !== presetId) {
    const cur = presets.find((p) => p.id === current);
    if (cur) effects = trace('preset.stop', () =>
      _stopPreset(resolvePreset(cur, presets), ctx.flatFixtures, effects),
    );
  }

  if (presetId) {
    const target = presets.find((p) => p.id === presetId);
    if (!target) {
      if (effects !== ctx.getEffects()) ctx.setEffects([...effects]);
      return;
    }
    forgetColorOverride(presetId);
    effects = trace('preset.apply', () =>
      _applyPreset(resolvePreset(target, presets), ctx.flatFixtures, effects),
    );
  }
  if (effects !== ctx.getEffects()) ctx.setEffects([...effects]);
  mark('preset.apply.done');

  // Engine-flush ZUERST → DMX raus, bevor der Vue-Render-Cascade beginnt.
  ctx.triggerCanvasSync();
  mark('preset.flush.done');
  measure('preset.total-sync', 'preset.start', 'preset.flush.done');

  // Vue-State (selectedPresetId) erst nach dem Engine-Tick aktualisieren.
  // Damit blockiert die ~20-Buttons-Re-Render-Kaskade nicht den Klick-Tick
  // und friert die laufende rAF-Animation nicht ein.
  queueMicrotask(() => {
    mark('preset.vue.start');
    ctx.setSelectedPresetId(presetId);
    mark('preset.vue.done');
    measure('preset.vue-cascade', 'preset.vue.start', 'preset.vue.done');
  });
}

function engineActivationContext(): PresetActivationContext {
  const engineStore = useEngineStore();
  return {
    savedPresets: engineStore.savedPresets,
    flatFixtures: engineStore.flatFixtures,
    getEffects: () => engineStore.effects,
    setEffects: (next) => engineStore.setEffects(next),
    getSelectedPresetId: () => engineStore.selectedPresetId,
    setSelectedPresetId: (id) => { engineStore.selectedPresetId = id; },
    triggerCanvasSync: () => engineStore.triggerCanvasSync(),
  };
}

export interface SetActivePresetOptions {
  /** Broadcast `preset.set` to other clients. Default true. */
  broadcast?: boolean;
  /** Persist as a `SetActivePreset` change so it survives reload. Default true. */
  persist?: boolean;
}

/**
 * THE entry point for activating / deactivating a preset. Every UI surface
 * (design sidebar, live buttons, controller twins, section members) and the
 * `preset.set` live op funnels through here, so `selectedPresetId` stays a
 * consistent single source of truth and the change syncs + persists.
 */
export function setActivePreset(presetId: string | null, opts: SetActivePresetOptions = {}): void {
  applyActivePreset(engineActivationContext(), presetId);

  const liveBus = useLiveBusStore();
  const fromRemote = liveBus.isApplyingRemote();

  // Broadcast und Persistierung in den nächsten Microtask schieben, damit der
  // synchrone Klick-Pfad nichts mehr außer dem Engine-Flush macht.
  queueMicrotask(() => {
    if (opts.broadcast !== false && !fromRemote) {
      liveBus.dispatch('preset.set', { presetId });
    }
    if (opts.persist !== false && !fromRemote) {
      persistChange('SetActivePreset', { presetId });
    }
  });
}

/** Activate the preset, or deactivate it if it is already the active one. */
export function toggleActivePreset(presetId: string): void {
  const engineStore = useEngineStore();
  setActivePreset(engineStore.selectedPresetId === presetId ? null : presetId);
}

// ─── Flash stack (press-and-hold) ────────────────────────────────────────────

/** Stop prevId (if any) and apply nextId (if any) without touching selectedPresetId. */
function _transitionFlash(prevId: string | null, nextId: string | null): void {
  const ctx = engineActivationContext();
  const presets = ctx.savedPresets;
  let effects = ctx.getEffects();
  if (prevId && prevId !== nextId) {
    const cur = presets.find(p => p.id === prevId);
    if (cur) effects = _stopPreset(resolvePreset(cur, presets), ctx.flatFixtures, effects);
  }
  if (nextId) {
    const target = presets.find(p => p.id === nextId);
    forgetColorOverride(nextId);
    if (target) effects = _applyPreset(resolvePreset(target, presets), ctx.flatFixtures, effects);
  }
  // One write for the whole transition (one packet rebuild).
  if (effects !== ctx.getEffects()) ctx.setEffects([...effects]);
  ctx.triggerCanvasSync();
}

/** Push a flash preset onto the hold-stack (button pressed). */
export function pressFlashPreset(key: string, presetId: string): void {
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
 * "Stop all": overwrites (blackout / strobe / blind), flashes and the active
 * preset end together and only one frame is output. Ending the overwrites
 * first on their own would briefly show the restored look before the preset
 * stops — a visible flash right after a held blackout.
 * Persists "no active preset"; broadcasting is up to the caller.
 */
export function stopEverything(opts: { fromRemote?: boolean } = {}): void {
  const engineStore = useEngineStore();
  const ctx = engineActivationContext();
  // Back to the look under the overwrites, without output yet.
  engineStore.clearOverwriteStack({ flush: false });
  const ids = new Set([engineStore.flashStack.at(-1)?.presetId ?? null, engineStore.selectedPresetId]);
  engineStore.flashStack = [];
  let effects = ctx.getEffects();
  for (const id of ids) {
    const preset = id ? ctx.savedPresets.find(p => p.id === id) : undefined;
    if (preset) effects = _stopPreset(resolvePreset(preset, ctx.savedPresets), ctx.flatFixtures, effects);
    forgetColorOverride(id);
  }
  if (effects !== ctx.getEffects()) ctx.setEffects([...effects]);
  ctx.setSelectedPresetId(null);
  // The single frame: everything stopped.
  ctx.triggerCanvasSync();
  if (!opts.fromRemote) queueMicrotask(() => persistChange('SetActivePreset', { presetId: null }));
}

/** Clear entire flash stack and restore the base preset (e.g. on page switch). */
export function clearFlashStack(): void {
  const engineStore = useEngineStore();
  const stack = engineStore.flashStack;
  if (stack.length === 0) return;
  const prevEffective = stack.at(-1)!.presetId;
  engineStore.flashStack = [];
  const base = engineStore.selectedPresetId;
  if (prevEffective !== base) _transitionFlash(prevEffective, base);
}

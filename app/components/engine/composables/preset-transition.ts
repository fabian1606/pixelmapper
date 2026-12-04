/**
 * The one transition between two active states (preset + layer assignments):
 * stop the previous composite, apply the next composite, one effect-list
 * write, one canvas sync (preset-layers plan §3.3). Shared by preset
 * activation, layer activation, the flash stack and project replay.
 */
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Effect } from '~/utils/effects/types';
import type { Preset } from '~/utils/engine/preset-types';
import type { LayerAssignment } from '~/utils/layers/types';
import { applyPreset as _applyPreset, stopPreset as _stopPreset } from './preset-apply';
import { NO_LAYERS, resolveActive } from './preset-stack';
import { clearSlotsFilledBy, sameAssignments } from './preset-slots';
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
  /** Active layer assignments; absent = no layers (minimal contexts). */
  getActiveLayers?: () => readonly LayerAssignment[];
  /** Replaces the active layer assignments (never mutates the old array). */
  setActiveLayers?: (next: LayerAssignment[]) => void;
  triggerCanvasSync: () => void;
}

// ── Deferred preset selection ────────────────────────────────────────────────

/** `selectedPresetId` write deferred to a microtask by the last transition. */
let pendingSelection: { set: (id: string | null) => void; id: string | null } | null = null;

/**
 * Writes a deferred `selectedPresetId` now. Every entry point that reads the
 * active preset calls this first: a second transition in the same tick (tail
 * replay of `SetActivePreset` + `SetActiveLayers`, two live buttons in one
 * MIDI batch, "Stop all" right after a preset press) must see the preset the
 * first one activated, not the one before it. No pending write: one check.
 */
export function settlePresetSelection(): void {
  const pending = pendingSelection;
  if (!pending) return;
  pendingSelection = null;
  pending.set(pending.id);
}

/** Preset by id (null for null / unknown ids). */
function findPreset(ctx: PresetActivationContext, id: string | null): Preset | null {
  return id ? (ctx.savedPresets.find(p => p.id === id) ?? null) : null;
}

/**
 * The assignments that stay under `presetId`: those in slots the preset does
 * not fill (plan §3.3). Fast path: no assignments → the same (empty) list.
 */
export function layersUnderPreset(ctx: PresetActivationContext, presetId: string | null, layers: readonly LayerAssignment[]): readonly LayerAssignment[] {
  if (layers.length === 0 || !presetId) return layers;
  const preset = findPreset(ctx, presetId);
  if (!preset) return layers;
  return clearSlotsFilledBy(layers, resolveActive(preset, NO_LAYERS, ctx.savedPresets, ctx.flatFixtures), ctx.savedPresets);
}

/**
 * Composite of a preset id with the given assignments (null when neither
 * contributes anything). Unknown preset ids count as "no preset".
 */
export function compositeOf(ctx: PresetActivationContext, presetId: string | null, layers: readonly LayerAssignment[]): Preset | null {
  return resolveActive(findPreset(ctx, presetId), layers, ctx.savedPresets, ctx.flatFixtures);
}

/**
 * Canonical transition to (`presetId`, `layers`): stop the current composite
 * when the preset or the assignments change, apply the next composite, write
 * the effect list once and flush once. Pure with respect to side channels: no
 * broadcast, no persistence.
 *
 * `selectedPresetId` is set in a microtask (after the engine flush, so the
 * Vue re-render cascade does not block the click tick). When the assignments
 * change, both are set synchronously instead, so a following call in the same
 * tick (e.g. tail replay of several layer changes) sees the new state.
 */
export function applyActiveState(ctx: PresetActivationContext, presetId: string | null, layers: readonly LayerAssignment[]): void {
  mark('preset.start');
  settlePresetSelection();
  const presets = ctx.savedPresets;
  const fixtures = ctx.flatFixtures;
  const current = ctx.getSelectedPresetId();
  const currentLayers = ctx.getActiveLayers?.() ?? NO_LAYERS;
  const layersChanged = !sameAssignments(currentLayers, layers);
  // The array that becomes `activeLayers`: the composite below is memoized
  // on it, so the unsaved-changes diff right after hits the cache.
  const nextLayers: LayerAssignment[] = layersChanged ? [...layers] : (layers as LayerAssignment[]);

  // Stop and apply chain on one effect list; it is written once below, so
  // the engine store rebuilds its effect packet only once per transition.
  let effects = ctx.getEffects();
  if (current !== presetId || layersChanged) {
    effects = trace('preset.stop', () => {
      const prev = compositeOf(ctx, current, currentLayers);
      return prev ? _stopPreset(prev, fixtures, effects) : effects;
    });
  }

  const target = findPreset(ctx, presetId);
  if (presetId && !target) {
    if (!layersChanged) {
      // Unknown preset (as before): the current one is stopped, nothing is
      // activated and no state changes.
      if (effects !== ctx.getEffects()) ctx.setEffects([...effects]);
      return;
    }
    // The layers change: they apply on their own.
    presetId = null;
  }

  if (presetId) forgetColorOverride(presetId);
  if (target || layers.length > 0) {
    effects = trace('preset.apply', () => {
      const next = resolveActive(target, nextLayers, presets, fixtures);
      return next ? _applyPreset(next, fixtures, effects) : effects;
    });
  }
  if (effects !== ctx.getEffects()) ctx.setEffects([...effects]);
  mark('preset.apply.done');

  // Engine-flush ZUERST → DMX raus, bevor der Vue-Render-Cascade beginnt.
  ctx.triggerCanvasSync();
  mark('preset.flush.done');
  measure('preset.total-sync', 'preset.start', 'preset.flush.done');

  if (layersChanged) {
    ctx.setActiveLayers?.(nextLayers);
    ctx.setSelectedPresetId(presetId);
    return;
  }

  // Vue-State (selectedPresetId) erst nach dem Engine-Tick aktualisieren.
  // Damit blockiert die ~20-Buttons-Re-Render-Kaskade nicht den Klick-Tick
  // und friert die laufende rAF-Animation nicht ein.
  // A transition later in this tick writes it first (`settlePresetSelection`).
  const pending = { set: ctx.setSelectedPresetId, id: presetId };
  pendingSelection = pending;
  queueMicrotask(() => {
    if (pendingSelection !== pending) return;
    pendingSelection = null;
    mark('preset.vue.start');
    ctx.setSelectedPresetId(pending.id);
    mark('preset.vue.done');
    measure('preset.vue-cascade', 'preset.vue.start', 'preset.vue.done');
  });
}

/**
 * Preset transition: activates `presetId` (or none) and clears the
 * assignments in the slots the preset fills; the others stay (plan §3.3).
 * Without active layers this is exactly the transition of before.
 */
export function applyActivePreset(ctx: PresetActivationContext, presetId: string | null): void {
  const layers = ctx.getActiveLayers?.() ?? NO_LAYERS;
  applyActiveState(ctx, presetId, layersUnderPreset(ctx, presetId, layers));
}

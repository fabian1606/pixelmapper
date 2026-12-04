/**
 * Entry points for layer presets (preset-layers plan §3.3, §10 "B", §11).
 *
 * A layer is applied as an assignment (layer preset + fixtures) next to the
 * active preset. Every change goes through `setActiveLayers` (or
 * `setActiveState` for preset + layers together), which runs the shared
 * transition (`applyActiveState`: stop previous composite, apply next
 * composite, one effect write, one canvas sync) and broadcasts / persists
 * the new assignment list like `setActivePreset` does for the preset.
 *
 * Lasting changes made while live layers are held (`layer-overlay.ts`)
 * change the lasting assignments under them, so releasing the held layers
 * does not undo them.
 */
import type { LayerAssignment, LayerFixtureId, LayerSlot } from '~/utils/layers/types';
import { assignLayer, layerSlotsOf, unassignLayer } from '~/utils/layers/slots';
import { resolvedPresetById, resolvedPresetMap } from '~/utils/layers/resolve';
import { useEngineStore } from '~/stores/engine-store';
import { useLiveBusStore } from '~/stores/live-bus-store';
import { persistChange } from './use-history';
import { applyActiveState, settlePresetSelection } from './preset-transition';
import { engineActivationContext, type SetActivePresetOptions } from './preset-activation';
import { sameAssignments, sameSlot } from './preset-slots';
import { layerTargetFor } from './layer-target';
import { layerOverlay } from './layer-overlay';

/** JSON copy of an assignment list (payloads must not alias the store's state). */
function payloadOf(assignments: readonly LayerAssignment[]): { assignments: LayerAssignment[] } {
  return { assignments: assignments.map(a => ({ presetId: a.presetId, fixtureIds: [...a.fixtureIds] })) };
}

/**
 * Replaces the active assignments (absolute). Runs the transition, then
 * broadcasts `layers.set` and persists `SetActiveLayers` (both skipped for
 * remote-applied changes and when `opts` says so). A list equal to the
 * current one does nothing.
 */
export function setActiveLayers(assignments: readonly LayerAssignment[], opts: SetActivePresetOptions = {}): void {
  // A preset change earlier in this tick has its selection written first.
  settlePresetSelection();
  const engineStore = useEngineStore();
  if (sameAssignments(engineStore.activeLayers, assignments)) return;
  applyActiveState(engineActivationContext(), engineStore.selectedPresetId, assignments);

  const liveBus = useLiveBusStore();
  const fromRemote = liveBus.isApplyingRemote();
  const payload = payloadOf(assignments);
  queueMicrotask(() => {
    if (opts.broadcast !== false && !fromRemote) liveBus.dispatch('layers.set', payload);
    if (opts.persist !== false && !fromRemote) persistChange('SetActiveLayers', payload);
  });
}

/** The lasting assignments: under the held live layers while some are held, else the active ones. */
function lastingLayers(): readonly LayerAssignment[] {
  return layerOverlay()?.base() ?? useEngineStore().activeLayers;
}

/**
 * Commits a lasting change of the assignments. While live layers are held,
 * the change goes into their base: the look is recomposed (broadcast), and
 * the lasting list is what is persisted.
 */
function commitLasting(next: readonly LayerAssignment[], opts: SetActivePresetOptions): void {
  const overlay = layerOverlay();
  if (!overlay) {
    setActiveLayers(next, opts);
    return;
  }
  overlay.setBase(next);
  setActiveLayers(overlay.compose(next), { ...opts, persist: false });
  if (opts.persist === false || useLiveBusStore().isApplyingRemote()) return;
  const payload = payloadOf(next);
  queueMicrotask(() => persistChange('SetActiveLayers', payload));
}

/**
 * Assigns the layer `presetId` to `fixtureIds` (they leave other assignments
 * of the same slot, L5), or removes it from all its fixtures with `null`.
 */
export function setLayerAssignment(presetId: string, fixtureIds: readonly LayerFixtureId[] | null, opts: SetActivePresetOptions = {}): void {
  const engineStore = useEngineStore();
  const current = lastingLayers();
  if (fixtureIds === null) {
    commitLasting(unassignLayer(current, presetId), opts);
    return;
  }
  // Resolved: a layer variant carries its slot / content only once resolved.
  const layer = resolvedPresetById(presetId, engineStore.savedPresets);
  if (!layer || layerSlotsOf(layer).length === 0) {
    console.warn('[layers] not a layer preset:', presetId);
    return;
  }
  commitLasting(assignLayer(current, layer, fixtureIds, engineStore.savedPresets), opts);
}

/**
 * Applies the layer with the target rule (L4: selection — group ids count
 * as their fixtures —, else the fixtures of the active preset, else every
 * fixture with the category); removes it from the target when it is
 * already on the whole target.
 */
export function toggleLayer(presetId: string, opts: SetActivePresetOptions = {}): void {
  // The target rule reads the active preset.
  settlePresetSelection();
  const engineStore = useEngineStore();
  // Resolved: a layer variant carries its slot / content only once resolved.
  const layer = resolvedPresetById(presetId, engineStore.savedPresets);
  if (!layer || layerSlotsOf(layer).length === 0) {
    console.warn('[layers] not a layer preset:', presetId);
    return;
  }
  const target = layerTargetFor(layer);
  if (target.length === 0) return;
  const current = lastingLayers();
  const own = new Set(current.filter(a => a.presetId === presetId).flatMap(a => a.fixtureIds.map(String)));
  const onWholeTarget = target.every(id => own.has(String(id)));
  commitLasting(
    onWholeTarget ? unassignLayer(current, presetId, target) : assignLayer(current, layer, target, engineStore.savedPresets),
    opts,
  );
}

/**
 * Removes every assignment of `slot` (only from `fixtureIds` when given):
 * the slot falls back to what the active preset has there. Several slots
 * are cleared in one transition.
 */
export function clearLayerSlot(slot: LayerSlot | readonly LayerSlot[], fixtureIds?: readonly LayerFixtureId[], opts: SetActivePresetOptions = {}): void {
  const engineStore = useEngineStore();
  const byId = resolvedPresetMap(engineStore.savedPresets);
  const current = lastingLayers();
  const slots: readonly LayerSlot[] = Array.isArray(slot) ? slot : [slot as LayerSlot];
  let next: LayerAssignment[] = [...current];
  for (const a of current) {
    const preset = byId.get(a.presetId);
    // A multi-category layer leaves these fixtures when it fills the slot.
    if (preset && layerSlotsOf(preset).some(s => slots.some(x => sameSlot(s, x)))) next = unassignLayer(next, a.presetId, fixtureIds);
  }
  commitLasting(next, opts);
}

/** Ids of the layer presets with an assignment in `slot` (for "which member is lit"). */
export function activeLayerIdsForSlot(slot: LayerSlot): string[] {
  const engineStore = useEngineStore();
  const byId = resolvedPresetMap(engineStore.savedPresets);
  const ids: string[] = [];
  for (const a of engineStore.activeLayers) {
    const preset = byId.get(a.presetId);
    if (preset && layerSlotsOf(preset).some(s => sameSlot(s, slot)) && !ids.includes(a.presetId)) ids.push(a.presetId);
  }
  return ids;
}

/**
 * Preset and layers in ONE transition (Step back restore, plan §11): stops
 * the current composite and applies (`presetId`, `assignments`) with one
 * effect write and one canvas sync. The assignments are taken as given —
 * unlike `setActivePreset`, slots the preset fills are not cleared.
 *
 * Broadcast: `preset.set` carries the assignments too, so other clients
 * also switch in one transition (the following `layers.set` is then a
 * no-op there). Persisted as the pair `SetActivePreset` + `SetActiveLayers`,
 * whose replay ends in the same state. While live layers are held, the
 * assignments become their base and the held layers stay on top.
 */
export function setActiveState(presetId: string | null, assignments: readonly LayerAssignment[], opts: SetActivePresetOptions = {}): void {
  settlePresetSelection();
  const engineStore = useEngineStore();
  const overlay = layerOverlay();
  if (overlay) overlay.setBase(assignments);
  const look = overlay ? overlay.compose(assignments) : assignments;
  const presetChanged = engineStore.selectedPresetId !== presetId;
  const layersChanged = !sameAssignments(engineStore.activeLayers, look);
  if (!presetChanged && !layersChanged) return;
  applyActiveState(engineActivationContext(), presetId, look);

  const liveBus = useLiveBusStore();
  const fromRemote = liveBus.isApplyingRemote();
  const lookPayload = payloadOf(look);
  const lasting = payloadOf(assignments);
  queueMicrotask(() => {
    if (fromRemote) return;
    if (opts.broadcast !== false) {
      if (presetChanged) liveBus.dispatch('preset.set', { presetId, assignments: lookPayload.assignments });
      if (layersChanged) liveBus.dispatch('layers.set', lookPayload);
    }
    if (opts.persist !== false) {
      if (presetChanged) persistChange('SetActivePreset', { presetId });
      persistChange('SetActiveLayers', lasting);
    }
  });
}

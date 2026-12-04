import { useEngineStore } from '~/stores/engine-store';
import { layerTargetFor, selectedFixtureKeys } from '~/components/engine/composables/layer-target';
import { setLayerOverlay, type LayerOverlay } from '~/components/engine/composables/layer-overlay';
import {
  clearLayerSlot,
  setActiveLayers,
  setLayerAssignment,
} from '~/components/engine/composables/layer-activation';
import { assignLayer } from '~/utils/layers/slots';
import type { LayerAssignment, LayerFixtureId } from '~/utils/layers/types';
import { sectionLayerSlots } from '~/utils/live/layer-section';
import type { LayerSectionSlot } from '~/utils/live/types';
import type { Preset } from '~/utils/engine/preset-types';

/**
 * Layer presets on live buttons and section slots (preset-layers plan §6).
 *
 * - Lasting presses assign the layer with the target rule L4 (selection,
 *   else the fixtures of the active preset, else every fixture).
 * - Held / timed / flash presses put a temporary assignment on the layer
 *   flash stack: the assignments from before the first held press are kept
 *   as the base, every held entry is assigned on top of it in press order,
 *   and the base comes back when the last entry is released. Releasing an
 *   entry from the middle just recomputes the stack, so several held
 *   buttons stay correct in any release order.
 *
 * Flash transitions are broadcast (other clients mirror the look via
 * `layers.set`) but not persisted; the base already is. While something is
 * held the stack is registered as the layer overlay, so a lasting change
 * made meanwhile (another layer button, a section slot, a preset switch,
 * Step back) updates the base instead of being lost on release.
 */

/** Layer preset with this id, or null when it is missing or an ordinary preset. */
export function findLayerPreset(presetId: string | undefined): Preset | null {
  if (!presetId) return null;
  const p = useEngineStore().savedPresets.find(x => x.id === presetId);
  return p?.layer ? p : null;
}

// Target rule L4 on this client (group ids in the selection expanded); shared with `toggleLayer`.
export { layerTargetFor };

/** Lasting assign of a layer on its target (section "press"). No-op without a target. */
export function assignLayerOnTarget(presetId: string): void {
  const layer = findLayerPreset(presetId);
  if (!layer) return;
  const target = layerTargetFor(layer);
  if (target.length > 0) setLayerAssignment(presetId, target);
}

/**
 * Section "Preset" slot: removes the assignments of a slot (of every
 * category of the kind for an `all` section) so it comes from
 * the active preset again, on the selection when there is one, else on all
 * fixtures.
 */
export function clearLayerSlotOnTarget(slot: LayerSectionSlot): void {
  const selected = selectedFixtureKeys();
  // `all` clears every category of the kind in one transition.
  clearLayerSlot(sectionLayerSlots(slot), selected.size > 0 ? [...selected] : undefined);
}

// ── Layer flash stack ───────────────────────────────────────────────────────

/** One held layer: who holds it and where it goes. */
interface LayerFlashEntry {
  key: string;
  presetId: string;
  fixtureIds: LayerFixtureId[];
}

/** Assignments before the first held press (null while nothing is held). */
let base: readonly LayerAssignment[] | null = null;
/** Held entries in press order. */
const entries: LayerFlashEntry[] = [];

/** `lasting` with every held entry assigned on top, in press order. */
function compose(lasting: readonly LayerAssignment[]): LayerAssignment[] {
  const engineStore = useEngineStore();
  let next: LayerAssignment[] = [...lasting];
  for (const e of entries) {
    const layer = engineStore.savedPresets.find(p => p.id === e.presetId);
    if (layer) next = assignLayer(next, layer, e.fixtureIds, engineStore.savedPresets);
  }
  return next;
}

/** The stack as the activation entry points see it while something is held. */
const overlay: LayerOverlay = {
  base: () => base ?? [],
  setBase: (next) => { base = next; },
  compose,
};

/** Writes base + every held entry as one transition. */
function applyStack(): void {
  setActiveLayers(compose(base ?? []), { persist: false });
}

/** Whether `key` holds a layer flash right now. */
export function isLayerFlashHeld(key: string): boolean {
  return entries.some(e => e.key === key);
}

/** Press of a held / timed / flash layer button: temporary assignment on its target. */
export function pressLayerFlash(key: string, presetId: string): void {
  if (isLayerFlashHeld(key)) return;
  const layer = findLayerPreset(presetId);
  if (!layer) return;
  const fixtureIds = layerTargetFor(layer);
  if (fixtureIds.length === 0) return;
  if (entries.length === 0) {
    base = useEngineStore().activeLayers ?? [];
    setLayerOverlay(overlay);
  }
  entries.push({ key, presetId, fixtureIds });
  applyStack();
}

/** Release of a held layer button: back to the base plus the entries still held. */
export function releaseLayerFlash(key: string): void {
  const idx = entries.findIndex(e => e.key === key);
  if (idx === -1) return;
  entries.splice(idx, 1);
  if (entries.length > 0) {
    applyStack();
    return;
  }
  const restore = [...(base ?? [])];
  base = null;
  setLayerOverlay(null);
  setActiveLayers(restore, { persist: false });
}

/** Forgets every held layer without restoring (Stop all ends the look anyway). */
export function resetLayerFlashes(): void {
  entries.length = 0;
  base = null;
  setLayerOverlay(null);
}

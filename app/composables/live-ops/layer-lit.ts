import { computed, effectScope, toRaw, type ComputedRef } from 'vue';
import { useEngineStore } from '~/stores/engine-store';
import { layerSlotsOf } from '~/utils/layers/slots';
import { resolvedPresetMap } from '~/utils/layers/resolve';
import { suppliedLayerIds } from '~/components/engine/composables/layer-slot-state';
import type { LayerSlot } from '~/utils/layers/types';
import { sectionLayerSlots } from '~/utils/live/layer-section';
import type { LayerSectionSlot } from '~/utils/live/types';

/**
 * Which layers are active, for the lit state of live buttons and section
 * slots (preset-layers plan §6).
 *
 * One shared computed per engine store, keyed on the identity of
 * `engineStore.activeLayers` (a shallowRef that is replaced, never mutated)
 * and the preset list. A button asks "is my layer active" / "is my slot
 * empty" with one Set lookup instead of scanning assignments or presets on
 * every render.
 */

/** Derived layer state. */
export interface LayerLitState {
  /**
   * Ids of layer presets that supply at least one of their slots somewhere:
   * by an assignment or a `source` row of the active preset.
   */
  activeIds: ReadonlySet<string>;
  /** Slot keys (`layerSlotKey`) that have at least one assignment (preset `source` rows do not count). */
  activeSlots: ReadonlySet<string>;
  /** Ids of the base layers that are active themselves or through one of their variants. */
  activeRootIds: ReadonlySet<string>;
}

/** Key of a slot: `<layer>:<category>`. */
export function layerSlotKey(slot: LayerSlot): string {
  return `${slot.layer}:${slot.category}`;
}

/** Shared empty set (no assignments). */
const EMPTY: ReadonlySet<string> = new Set();

/** One shared computed per engine store instance (one per Pinia). */
const shared = new WeakMap<object, ComputedRef<LayerLitState>>();

/** Shared lit state of the active engine store. Reactive. */
export function layerLitState(): LayerLitState {
  const engineStore = useEngineStore();
  const key = toRaw(engineStore) as object;
  let state = shared.get(key);
  if (!state) {
    // Detached scope: the computed outlives the component that created it first.
    state = effectScope(true).run(() => computed<LayerLitState>(() => {
      const assignments = engineStore.activeLayers ?? [];
      const allPresets = engineStore.savedPresets;
      const selectedId = engineStore.selectedPresetId;
      const activePreset = selectedId ? allPresets.find(p => p.id === selectedId) ?? null : null;
      // Memoized per (presets, assignments, active preset): a layer is lit while it
      // supplies a slot — by an assignment or a `source` row of the active preset
      // (same rule as the editor's preset list).
      const activeIds = suppliedLayerIds(assignments, allPresets, activePreset);
      // Slots are only "taken" by assignments: a layer the preset itself brings
      // is still the preset's content, so its "Preset" slot stays lit.
      const assignedIds = assignments.length > 0 ? suppliedLayerIds(assignments, allPresets) : EMPTY;
      const activeSlots = new Set<string>();
      const activeRootIds = new Set<string>();
      if (activeIds.size > 0 || assignedIds.size > 0) {
        // Only supplying layers (variants resolved) are looked at.
        const presets = resolvedPresetMap(allPresets);
        for (const id of activeIds) {
          const p = presets.get(id);
          // A variant's `basePresetId` is always its root layer.
          if (p) activeRootIds.add(p.basePresetId ?? p.id);
        }
        for (const id of assignedIds) {
          const p = presets.get(id);
          for (const slot of p ? layerSlotsOf(p) : []) activeSlots.add(layerSlotKey(slot));
        }
      }
      return { activeIds, activeSlots, activeRootIds };
    }))!;
    shared.set(key, state);
  }
  return state.value;
}

/** Whether a layer preset is assigned to any fixture. Reactive. */
export function isLayerActive(presetId: string | undefined): boolean {
  return !!presetId && layerLitState().activeIds.has(presetId);
}

/**
 * Whether a section slot has no assignment (its content comes from the
 * active preset); for `all`, no category of the kind has one. Reactive.
 */
export function isLayerSlotEmpty(slot: LayerSectionSlot): boolean {
  const active = layerLitState().activeSlots;
  return !sectionLayerSlots(slot).some(s => active.has(layerSlotKey(s)));
}

/**
 * Lit state of a section slot that is about layers, or null for any other
 * slot (the caller then uses its own rule). The "Preset" slot of a 'layers'
 * section is lit while its slot has no assignment; a slot bound to a layer
 * preset is lit while that layer is assigned. A 'layers' section lists
 * only base layers, so there a base is also lit while one of its variants
 * is assigned. Reactive.
 */
export function layerSlotLit(bound: {
  preset: { id: string; layer?: unknown; basePresetId?: string };
  clearsLayerSlot?: LayerSectionSlot;
  membership?: { section: { source: string } };
}): boolean | null {
  if (bound.clearsLayerSlot) return isLayerSlotEmpty(bound.clearsLayerSlot);
  // A picked variant (Choose) is its own button and only lit while it is assigned itself.
  if (bound.preset.layer && !bound.preset.basePresetId && bound.membership?.section.source === 'layers') {
    return layerLitState().activeRootIds.has(bound.preset.id);
  }
  if (bound.preset.layer) return isLayerActive(bound.preset.id);
  return null;
}

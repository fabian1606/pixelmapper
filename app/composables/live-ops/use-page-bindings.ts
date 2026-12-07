import { computed, effectScope, toRaw, type ComputedRef } from 'vue';
import { useLiveModeStore } from '~/stores/live-mode-store';
import { useEngineStore } from '~/stores/engine-store';
import { layerLitState } from '~/composables/live-ops/layer-lit';
import { EMPTY_PAGE_BINDINGS, resolvePageBindings, type PageBindings } from '~/utils/live/section-bindings';

/**
 * One shared, reactive resolution of the active page's section bindings
 * (ADR 0005 P0). Every twin pad and canvas button reads its slot from this
 * map, so a change (preset switch, section edit, fixture layout) resolves
 * each section exactly once for the whole page instead of once per widget
 * and helper call.
 */

/** Shared computed per live-mode store instance (one per Pinia). */
const shared = new WeakMap<object, ComputedRef<PageBindings>>();

/** Reactive member bindings of the active page (lazy; recomputed only when its inputs change). */
export function usePageBindings(): ComputedRef<PageBindings> {
  const liveStore = useLiveModeStore();
  const engineStore = useEngineStore();
  const key = toRaw(liveStore) as object;
  const existing = shared.get(key);
  if (existing) return existing;
  // Detached scope: the computed outlives the component that happened to create it first.
  const created = effectScope(true).run(() => computed<PageBindings>(() => {
    const page = liveStore.activePage;
    if (!page?.sections?.length) return EMPTY_PAGE_BINDINGS;
    return resolvePageBindings(page, {
      savedPresets: engineStore.savedPresets,
      selectedPresetId: engineStore.selectedPresetId,
      fixtures: engineStore.flatFixtures,
      // Only read by 'layer-variants' sections; a memoized set that changes with the assignments.
      activeLayerIds: layerLitState().activeIds,
    });
  }))!;
  shared.set(key, created);
  return created;
}

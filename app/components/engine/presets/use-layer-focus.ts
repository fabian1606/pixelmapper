/**
 * Click on a part row of a layer (Layers side): does for a layer part what
 * a click on a preset's effect row does — the layer runs, its fixtures are
 * selected, the properties panel opens on the part's category and layer tab
 * and the part's first element is selected, so the canvas shows its handles.
 *
 * 1. Not active → applied with the target rule (`toggleLayer`).
 * 2. `activeLayerLiveEffect(id, category)` names the part's live effect
 *    (ids derived like `materializeLayer`, no recomputing here) and its
 *    fixtures.
 * 3. The fixtures are selected (the panel's `selectFixtures` emit).
 * 4. The selection goes through the effect editor store, as the timeline
 *    does: `requestCategory` opens the category, and the effect sync selects
 *    the element once the panel session (category + fixtures) opens. When
 *    the same session is already open, the element is selected directly
 *    (no session change would apply the request).
 *
 * Runs on click only.
 */
import type { EffectLayer } from '~/utils/effects/types';
import type { LayerFixtureId } from '~/utils/layers/types';
import { toggleLayer } from '~/components/engine/composables/layer-activation';
import { activeLayerLiveEffect, liveElementId } from '~/components/engine/composables/layer-live-effect';
import { useEffectEditorStore } from '~/stores/effect-editor-store';
import type { LayerContentRow } from './layer-content-rows';

/** Dependencies of the focus action. */
export interface LayerFocusDeps {
  /** True while the layer is assigned to any fixture. */
  isActive: (presetId: string) => boolean;
  /** Selects fixtures on the canvas (the panel's `selectFixtures` emit). */
  selectFixtures: (ids: LayerFixtureId[]) => void;
}

/** True when two fixture-id lists hold the same ids (order ignored). */
function sameIds(a: readonly LayerFixtureId[], b: readonly LayerFixtureId[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a.map(String));
  return b.every(id => set.has(String(id)));
}

/** Focus action bound to the panel. */
export function useLayerFocus(deps: LayerFocusDeps) {
  /**
   * Shows the part `row` of layer `presetId` (its first element; just the
   * tab when the part is empty). Returns false when the part cannot run on
   * any fixture (nothing is selected then).
   */
  function focusLayerElement(presetId: string, row: Pick<LayerContentRow, 'layer' | 'category' | 'firstElementId'>): boolean {
    if (!deps.isActive(presetId)) toggleLayer(presetId);
    const live = activeLayerLiveEffect(presetId, row.category);
    if (!live) return false;
    deps.selectFixtures([...live.fixtureIds]);
    const layer: EffectLayer = row.layer;
    const first = row.firstElementId;
    const id = first === null ? null : layer === 'steps' ? first : liveElementId(live, first);
    const editor = useEffectEditorStore();
    const sameSession = editor.panelCategory === live.category && sameIds(editor.panelFixtures.map(f => f.id), live.fixtureIds);
    if (sameSession) {
      editor.clearCategoryRequest();
      if (id === null) editor.selectTab(layer);
      else editor.select(layer, id);
    } else {
      editor.requestCategory(live.category, id === null ? { tab: layer } : { select: { layer, id } });
    }
    return true;
  }

  return { focusLayerElement };
}

/** Return type of `useLayerFocus`. */
export type LayerFocus = ReturnType<typeof useLayerFocus>;

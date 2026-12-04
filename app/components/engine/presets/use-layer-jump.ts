/**
 * "Jump to the layer" from a linked slot of an expanded preset (UX
 * prototype: the panel switches to Layers and the entry flashes; the entry
 * scrolls itself into view when it sees the highlight).
 */
import { ref, type Ref } from 'vue';
import type { Preset } from '~/utils/engine/preset-types';
import type { PanelSide } from './use-panel-side';

/** How long a jumped-to entry stays highlighted (ms). */
export const LAYER_HIGHLIGHT_MS = 1600;

/** Dependencies of the jump. */
export interface LayerJumpDeps {
  side: Ref<PanelSide>;
  savedPresets: Readonly<Ref<Preset[]>>;
}

/** Highlight state of the Layers side. */
export function useLayerJump(deps: LayerJumpDeps) {
  /** Id of the highlighted layer entry, or null. */
  const highlightedId = ref<string | null>(null);

  let timer: ReturnType<typeof setTimeout> | null = null;

  /** Switches to the Layers side and highlights `layerId` for a moment. */
  function jumpToLayer(layerId: string) {
    if (!deps.savedPresets.value.some(p => p.id === layerId)) return;
    deps.side.value = 'layers';
    highlightedId.value = layerId;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      highlightedId.value = null;
      timer = null;
    }, LAYER_HIGHLIGHT_MS);
  }

  return { highlightedId, jumpToLayer };
}

/** Return type of `useLayerJump`. */
export type LayerJump = ReturnType<typeof useLayerJump>;

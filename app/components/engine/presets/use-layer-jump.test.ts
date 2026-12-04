/**
 * Jump from a linked slot to its layer: switches to the Layers side and
 * highlights the entry for a moment.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import type { Preset } from '~/utils/engine/preset-types';
import type { PanelSide } from './use-panel-side';
import { LAYER_HIGHLIGHT_MS, useLayerJump } from './use-layer-jump';

/** Panel state with one layer. */
function setup() {
  const side = ref<PanelSide>('presets');
  const savedPresets = ref<Preset[]>([
    { id: 'sweep', name: 'Sweep', createdAt: '', categories: [], layer: 'motion' },
  ]);
  return { side, jump: useLayerJump({ side, savedPresets }) };
}

afterEach(() => { vi.useRealTimers(); });

describe('useLayerJump', () => {
  it('switches to Layers and highlights the entry for a moment', () => {
    vi.useFakeTimers();
    const { side, jump } = setup();
    jump.jumpToLayer('sweep');
    expect(side.value).toBe('layers');
    expect(jump.highlightedId.value).toBe('sweep');
    vi.advanceTimersByTime(LAYER_HIGHLIGHT_MS);
    expect(jump.highlightedId.value).toBeNull();
  });

  it('ignores unknown ids', () => {
    const { side, jump } = setup();
    jump.jumpToLayer('gone');
    expect(side.value).toBe('presets');
    expect(jump.highlightedId.value).toBeNull();
  });
});

/**
 * Click on a layer's part row: applies an inactive layer first, selects
 * the live fixtures and selects the element through the effect editor store
 * (request while the session changes, direct select when it does not).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const toggleLayer = vi.fn();
vi.mock('~/components/engine/composables/layer-activation', () => ({ toggleLayer: (id: string) => toggleLayer(id) }));
const activeLayerLiveEffect = vi.fn();
vi.mock('~/components/engine/composables/layer-live-effect', () => ({
  activeLayerLiveEffect: (id: string, category?: string) => activeLayerLiveEffect(id, category),
  liveElementId: (live: { effectId: string }, id: string) => `${live.effectId}/${id}`,
}));
const editor = {
  panelCategory: null as string | null,
  panelFixtures: [] as { id: string | number }[],
  requestCategory: vi.fn(),
  clearCategoryRequest: vi.fn(),
  select: vi.fn(),
  selectTab: vi.fn(),
};
vi.mock('~/stores/effect-editor-store', () => ({ useEffectEditorStore: () => editor }));

const { useLayerFocus } = await import('./use-layer-focus');

/** Live effect of the "Sweep" motion layer on fixtures 1, 2. */
const live = { presetId: 'sweep', slot: { layer: 'motion', category: 'dimmer' }, category: 'intensity', fixtureIds: [1, 2], effectId: 'fx' };

beforeEach(() => {
  toggleLayer.mockReset();
  activeLayerLiveEffect.mockReset().mockReturnValue(live);
  editor.panelCategory = null;
  editor.panelFixtures = [];
  editor.requestCategory.mockReset();
  editor.clearCategoryRequest.mockReset();
  editor.select.mockReset();
  editor.selectTab.mockReset();
});

/** Motion part row of the "Sweep" layer with first segment `seg1`. */
const motionRow = { layer: 'motion' as const, category: 'dimmer' as const, firstElementId: 'seg1' };

describe('useLayerFocus', () => {
  it('applies an inactive layer, selects its fixtures and requests the category with the element', () => {
    const selectFixtures = vi.fn();
    const { focusLayerElement } = useLayerFocus({ isActive: () => false, selectFixtures });
    expect(focusLayerElement('sweep', motionRow)).toBe(true);
    expect(toggleLayer).toHaveBeenCalledWith('sweep');
    expect(activeLayerLiveEffect).toHaveBeenCalledWith('sweep', 'dimmer');
    expect(selectFixtures).toHaveBeenCalledWith([1, 2]);
    expect(editor.requestCategory).toHaveBeenCalledWith('intensity', { select: { layer: 'motion', id: 'fx/seg1' } });
    expect(editor.select).not.toHaveBeenCalled();
  });

  it('does not toggle an active layer off', () => {
    const { focusLayerElement } = useLayerFocus({ isActive: () => true, selectFixtures: vi.fn() });
    focusLayerElement('sweep', motionRow);
    expect(toggleLayer).not.toHaveBeenCalled();
  });

  it('selects directly when the same session is already open', () => {
    editor.panelCategory = 'intensity';
    editor.panelFixtures = [{ id: 2 }, { id: 1 }];
    const { focusLayerElement } = useLayerFocus({ isActive: () => true, selectFixtures: vi.fn() });
    focusLayerElement('sweep', motionRow);
    expect(editor.clearCategoryRequest).toHaveBeenCalled();
    expect(editor.select).toHaveBeenCalledWith('motion', 'fx/seg1');
    expect(editor.requestCategory).not.toHaveBeenCalled();
  });

  it('selects the first step of a values part', () => {
    activeLayerLiveEffect.mockReturnValue({ ...live, slot: { layer: 'steps', category: 'color' }, category: 'color', effectId: null });
    const { focusLayerElement } = useLayerFocus({ isActive: () => true, selectFixtures: vi.fn() });
    focusLayerElement('red', { layer: 'steps', category: 'color', firstElementId: '0' });
    expect(editor.requestCategory).toHaveBeenCalledWith('color', { select: { layer: 'steps', id: '0' } });
  });

  it('opens only the tab of an empty part', () => {
    const { focusLayerElement } = useLayerFocus({ isActive: () => true, selectFixtures: vi.fn() });
    focusLayerElement('sweep', { ...motionRow, firstElementId: null });
    expect(editor.requestCategory).toHaveBeenCalledWith('intensity', { tab: 'motion' });
  });

  it('does nothing more when the layer cannot run anywhere', () => {
    activeLayerLiveEffect.mockReturnValue(null);
    const selectFixtures = vi.fn();
    const { focusLayerElement } = useLayerFocus({ isActive: () => false, selectFixtures });
    expect(focusLayerElement('sweep', motionRow)).toBe(false);
    expect(selectFixtures).not.toHaveBeenCalled();
    expect(editor.requestCategory).not.toHaveBeenCalled();
  });
});

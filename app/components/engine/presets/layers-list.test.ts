/**
 * Layers side: the guide (below the sections) while there is no layer,
 * plain-text section headers, base layers as accordion entries in the
 * preset look, variants nested in the expanded entry with its content rows.
 */
import { describe, expect, it, vi } from 'vitest';
import { defineComponent, h, nextTick, ref } from 'vue';
import { mount } from '@vue/test-utils';
import type { Preset } from '~/utils/engine/preset-types';
import type { LayerAssignment } from '~/utils/layers/types';
import { createEffect, createMotionSegment } from '~/utils/effects/defaults';

vi.mock('~/stores/engine-store', () => ({ useEngineStore: () => { throw new Error('no store in tests'); } }));
vi.mock('~/components/engine/composables/preset-layer-links', () => ({ layerUsageCounts: () => new Map() }));
vi.mock('~/components/engine/composables/layer-slot-state', () => ({ suppliedLayerIds: () => new Set() }));

const { default: LayersList } = await import('./LayersList.vue');
const { PRESET_PANEL_CONTEXT } = await import('./preset-panel-context');
const { usePresetLists } = await import('./use-preset-lists');
const { usePresetRename } = await import('./use-preset-rename');

/** Motion effect with one travel segment `seg`. */
function motionEffect() {
  const effect = createEffect('intensity', 'motion', []);
  effect.motion.items = [createMotionSegment('travel', { id: 'seg' })];
  return effect;
}

/** Motion layer, or (with `base`) a patch variant of it. */
const layer = (id: string, base?: string): Preset => (base
  ? { id, name: id, createdAt: '', categories: [], layer: 'motion', basePresetId: base, contentPatch: {} }
  : { id, name: id, createdAt: '', categories: [], layer: 'motion', content: { layer: 'motion', parts: [{ category: 'dimmer', effect: motionEffect() }] } });

/** Mounts the Layers side over `presets` with a minimal panel context. */
function mountList(presets: Preset[], open?: string, canSave = false) {
  const savedPresets = ref(presets);
  const openLayer = ref<string | undefined>(open);
  const lists = usePresetLists({ savedPresets, selectedPresetId: ref(null), activeLayers: ref<LayerAssignment[]>([]) });
  const ctx = {
    lists,
    rename: usePresetRename({ savedPresets, history: { execute: vi.fn() } }),
    layerSave: { addState: () => ({ enabled: canSave, reason: 'nothing' }), saveLayer: () => [] },
    layerActions: { toggle: vi.fn() },
    layerEdit: { canOverwrite: () => false, canCreateVariant: () => false },
    layerJump: { highlightedId: ref(null) },
    openContextMenu: vi.fn(),
    openLayer,
    onLayerContentClick: vi.fn(),
  };
  const Host = defineComponent({
    provide: { [PRESET_PANEL_CONTEXT as symbol]: ctx },
    setup: () => () => h(LayersList),
  });
  return { wrapper: mount(Host, { attachTo: document.body }), ctx };
}

describe('LayersList', () => {
  it('shows the guide without layers, below the sections; no save icon while nothing can be saved', () => {
    const w = mountList([]).wrapper;
    const guide = w.find('[data-testid="layers-empty"]');
    expect(guide.text()).toContain('No Layers');
    expect(w.findAll('[data-testid="layer-add"]')).toHaveLength(0);
    expect(w.text()).not.toContain('layers yet');
    // Every section comes before the guide in document order.
    for (const section of w.findAll('[data-layer-section]')) {
      expect(section.element.compareDocumentPosition(guide.element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    w.unmount();
  });

  it('keeps the section header at one fixed height with and without the save icon', () => {
    const headers = (canSave: boolean) => {
      const w = mountList([], undefined, canSave).wrapper;
      const out = w.findAll('[data-testid="layer-section-header"]').map(h => ({ classes: h.classes(), icon: h.find('[data-testid="layer-add"]').exists() }));
      w.unmount();
      return out;
    };
    const without = headers(false);
    const withIcon = headers(true);
    expect(without.every(h => !h.icon)).toBe(true);
    expect(withIcon.every(h => h.icon)).toBe(true);
    // Same fixed height class (fits the size-6 button), no vertical padding that the icon could change.
    for (const h of [...without, ...withIcon]) {
      expect(h.classes).toContain('h-8');
      expect(h.classes.some(c => /^p[ytb]-/.test(c))).toBe(false);
    }
  });

  it('lists base layers as entries, headers carry no icon', () => {
    const w = mountList([layer('sweep'), layer('fast', 'sweep')]).wrapper;
    expect(w.find('[data-testid="layers-empty"]').exists()).toBe(false);
    expect(w.findAll('[data-testid="layer-entry"]')).toHaveLength(1);
    // The count includes the variant, as the preset count does.
    expect(w.find('[data-layer-section="motion"] > div').text()).toContain('2');
    // Header = first child of the section: only the fold chevron while nothing can be saved.
    const header = w.find('[data-layer-section="motion"] > div');
    expect(header.findAll('svg')).toHaveLength(1);
    expect(header.find('[data-testid="layer-add"]').exists()).toBe(false);
    w.unmount();
  });

  it('the chevron folds a section away and brings it back', async () => {
    const w = mountList([layer('sweep')]).wrapper;
    const toggle = w.find('[data-layer-section="motion"] [data-testid="layer-section-toggle"]');
    expect(toggle.attributes('aria-expanded')).toBe('true');
    await toggle.trigger('click');
    expect(w.findAll('[data-testid="layer-entry"]')).toHaveLength(0);
    expect(toggle.attributes('aria-expanded')).toBe('false');
    await toggle.trigger('click');
    expect(w.findAll('[data-testid="layer-entry"]')).toHaveLength(1);
    w.unmount();
  });

  it('expanded, shows the content rows and the variants; a row click reports the element', async () => {
    const { wrapper: w, ctx } = mountList([layer('sweep'), layer('fast', 'sweep')], 'sweep');
    await nextTick();
    expect(w.findAll('[data-testid="layer-variant"]')).toHaveLength(1);
    const rows = w.findAll('[data-testid="layer-content-row"]');
    // One part (Dimmer) on the base and one on the variant.
    expect(rows).toHaveLength(2);
    expect(rows[0]!.text()).toContain('Dimmer');
    await rows[0]!.trigger('click');
    expect(ctx.onLayerContentClick).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'sweep' }),
      expect.objectContaining({ layer: 'motion', category: 'dimmer', firstElementId: 'seg' }),
    );
    w.unmount();
  });
});

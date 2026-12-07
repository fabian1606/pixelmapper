/**
 * EffectCanvasOverlay, texture handles (texture package 2026-12): the
 * arrow and the cells grid of the selected texture are dragged on the
 * canvas, preview live, commit one undo step and Esc restores.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';
import { computed, defineComponent, h, nextTick, shallowRef } from 'vue';
import { createEffect, createTexture } from '~/utils/effects/defaults';
import { MIN_CELL_SIZE } from '~/utils/effects/texture-features';
import type { Effect } from '~/utils/effects/types';

// ── useActiveEffect stand-in ─────────────────────────────────────────────────

const effect = shallowRef<Effect | null>(null);
/** Effect fixtures (normalized positions). */
const fixtures = shallowRef<{ id: string; fixturePosition: { x: number; y: number }; channels: never[] }[]>([]);
const calls = { update: [] as string[], commit: [] as string[], cancel: 0 };
let previewed: Effect | null = null;

vi.mock('~/composables/effects/use-active-effect', () => ({
  useActiveEffect: () => ({
    effect,
    stepsEffect: effect,
    focused: effect,
    groups: computed(() => ({ motion: effect.value ? [effect.value] : [], texture: effect.value ? [effect.value] : [] })),
    category: shallowRef('color'),
    fixtures,
    stepsChaser: shallowRef(null),
    ensureEffect: () => effect.value,
    update: (mutator: (e: Effect) => Effect, description: string) => {
      effect.value = mutator(effect.value!);
      calls.update.push(description);
    },
    preview: (mutator: (e: Effect) => Effect) => {
      previewed = mutator(effect.value!);
    },
    commitPreview: (description: string) => {
      if (previewed) effect.value = previewed;
      previewed = null;
      calls.commit.push(description);
    },
    cancelPreview: () => {
      previewed = null;
      calls.cancel++;
    },
  }),
}));

vi.mock('~/composables/effects/use-baked-effect-edit', () => ({
  useBakedEffectEdit: () => ({ commit: () => true }),
}));

vi.mock('./use-pattern-groups', () => ({ usePatternGroups: () => shallowRef([]) }));

const { useEffectEditorStore } = await import('~/stores/effect-editor-store');
const EffectCanvasOverlay = (await import('./EffectCanvasOverlay.vue')).default;

/** Overlay (1000 px canvas = world) inside a parent that records presses reaching the canvas. */
function mountOverlay() {
  const parentDown = vi.fn();
  const Host = defineComponent({
    setup: () => () => h('div', { onMousedown: parentDown }, [
      h(EffectCanvasOverlay, {
        editorWidth: 1000,
        editorHeight: 1000,
        camera: { x: 0, y: 0, scale: 1 },
        worldWidth: 1000,
        worldHeight: 1000,
        worldToViewport: (wx: number, wy: number) => ({ x: wx, y: wy }),
      }),
    ]),
  });
  return { wrapper: mount(Host, { attachTo: document.body }), parentDown };
}

/** Shows effect `e` in the Texture tab with texture `id` selected. */
function showTexture(e: Effect, id: string) {
  effect.value = e;
  const editor = useEffectEditorStore();
  editor.openEffect(e.id, { steps: ['0', '1'], motion: e.motion.items.map(s => s.id), texture: e.texture.items.map(t => t.id) });
  editor.selectTab('texture');
  editor.select('texture', id);
  return editor;
}

/** Mouse event at viewport px. */
function mouse(target: EventTarget, type: string, x: number, y: number) {
  target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 }));
}

/** Key press on the document. */
function key(k: string) {
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
}

beforeEach(() => {
  setActivePinia(createPinia());
  effect.value = null;
  previewed = null;
  fixtures.value = [
    { id: 'a', fixturePosition: { x: 0.2, y: 0.2 }, channels: [] },
    { id: 'b', fixturePosition: { x: 0.8, y: 0.8 }, channels: [] },
  ];
  calls.update = [];
  calls.commit = [];
  calls.cancel = 0;
});

describe('texture arrow', () => {
  it('shows no arrow for a noise without patches, an arrow with patches', async () => {
    const flat = createTexture('noise');
    const e = createEffect('color', 'motion', ['a', 'b']);
    e.texture.items = [flat];
    showTexture(e, flat.id);
    const { wrapper } = mountOverlay();
    await nextTick();
    expect(wrapper.find('[data-texture-arrow]').exists()).toBe(false);
    effect.value = { ...e, texture: { ...e.texture, items: [{ ...flat, params: { ...flat.params, coherence: 0.5 } }] } };
    await nextTick();
    expect(wrapper.find('[data-texture-arrow]').exists()).toBe(true);
    expect(wrapper.find('[data-texture-handle="arrowTip"] title').text()).toContain('patch size');
    wrapper.unmount();
  });

  it('dragging the tip of the default arrow stores the arrow in one "Change Arrow" step', async () => {
    const t = createTexture('noise', { params: { ...createTexture('noise').params, coherence: 0.5 } });
    const e = createEffect('color', 'motion', ['a', 'b']);
    e.texture.items = [t];
    showTexture(e, t.id);
    const { wrapper, parentDown } = mountOverlay();
    await nextTick();
    // Default arrow starts at the rig center (0.5, 0.5).
    mouse(wrapper.find('[data-texture-handle="arrowTip"]').element, 'mousedown', 600, 500);
    mouse(window, 'mousemove', 500, 650);
    await nextTick();
    // The arrow follows the preview while dragging.
    expect(wrapper.find('[data-texture-handle="arrowTip"]').attributes('points')!.startsWith('500,650')).toBe(true);
    expect(calls.commit).toEqual([]);
    mouse(window, 'mousemove', 500, 700);
    mouse(window, 'mouseup', 500, 700);
    expect(calls.commit).toEqual(['Change Arrow']);
    expect(effect.value!.texture.items[0]!.arrow).toEqual({ from: { x: 0.5, y: 0.5 }, to: { x: 0.5, y: 0.7 } });
    expect(parentDown).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('dragging the tail of a wave arrow moves it ("Move Arrow")', async () => {
    const t = createTexture('strobe', { offset: 'direction', arrow: { from: { x: 0.2, y: 0.5 }, to: { x: 0.4, y: 0.5 } } });
    const e = createEffect('color', 'motion', ['a', 'b']);
    e.texture.items = [t];
    showTexture(e, t.id);
    const { wrapper } = mountOverlay();
    await nextTick();
    expect(wrapper.find('[data-texture-handle="arrowMove"] title').text()).toContain('wavelength');
    mouse(wrapper.find('[data-texture-handle="arrowMove"]').element, 'mousedown', 200, 500);
    mouse(window, 'mousemove', 300, 600);
    mouse(window, 'mouseup', 300, 600);
    expect(calls.commit).toEqual(['Move Arrow']);
    const a = effect.value!.texture.items[0]!.arrow!;
    expect(a.from.x).toBeCloseTo(0.3);
    expect(a.from.y).toBeCloseTo(0.6);
    expect(a.to.x).toBeCloseTo(0.5);
    expect(a.to.y).toBeCloseTo(0.6);
    wrapper.unmount();
  });

  it('Esc during a drag cancels the preview and commits nothing', async () => {
    const t = createTexture('strobe', { offset: 'direction' });
    const e = createEffect('color', 'motion', ['a', 'b']);
    e.texture.items = [t];
    showTexture(e, t.id);
    const { wrapper } = mountOverlay();
    await nextTick();
    mouse(wrapper.find('[data-texture-handle="arrowTip"]').element, 'mousedown', 650, 500);
    mouse(window, 'mousemove', 500, 900);
    key('Escape');
    mouse(window, 'mouseup', 500, 900);
    expect(calls.cancel).toBe(1);
    expect(calls.commit).toEqual([]);
    expect(effect.value!.texture.items[0]!.arrow).toBeUndefined();
    wrapper.unmount();
  });
});

describe('texture cells grid', () => {
  it('draws the grid for the cells unit only, in the current face', async () => {
    const t = createTexture('sparkle', { unit: 'cells', cells: { shape: 'hex', origin: { x: 0.5, y: 0.5 }, size: 0.1 } });
    const e = createEffect('color', 'motion', ['a', 'b']);
    e.texture.items = [t];
    showTexture(e, t.id);
    const { wrapper } = mountOverlay();
    await nextTick();
    expect(wrapper.find('[data-texture-cells] [data-pattern-grid]').exists()).toBe(true);
    expect(wrapper.find('[data-texture-cells] [data-handle="move"] title').text()).toBe('Move cells');
    expect(wrapper.find('[data-texture-cells] [data-handle="cell"] title').text()).toBe('Cell size · rotation');
    const { useCanvasViewStore } = await import('~/stores/canvas-view-store');
    useCanvasViewStore().setFace('front');
    await nextTick();
    expect(wrapper.find('[data-texture-cells]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('size handle sets size and rotation in one "Change Cells" step', async () => {
    const t = createTexture('noise', { unit: 'cells', cells: { shape: 'squares', origin: { x: 0.5, y: 0.5 }, size: 0.1 } });
    const e = createEffect('color', 'motion', ['a', 'b']);
    e.texture.items = [t];
    showTexture(e, t.id);
    const { wrapper } = mountOverlay();
    await nextTick();
    mouse(wrapper.find('[data-texture-cells] [data-handle="cell"]').element, 'mousedown', 600, 500);
    mouse(window, 'mousemove', 550, 520);
    mouse(window, 'mousemove', 500, 700);
    mouse(window, 'mouseup', 500, 700);
    expect(calls.commit).toEqual(['Change Cells']);
    const c = effect.value!.texture.items[0]!.cells!;
    expect(c.size).toBeCloseTo(0.2);
    expect(c.angle).toBeCloseTo(Math.PI / 2);
    expect(c.origin).toEqual({ x: 0.5, y: 0.5 });
    wrapper.unmount();
  });

  it('move handle of the default grid stores the moved grid ("Move Cells")', async () => {
    const t = createTexture('sparkle', { unit: 'cells' });
    const e = createEffect('color', 'motion', ['a', 'b']);
    e.texture.items = [t];
    showTexture(e, t.id);
    const { wrapper } = mountOverlay();
    await nextTick();
    // Default grid: origin at the rig center (0.5, 0.5).
    mouse(wrapper.find('[data-texture-cells] [data-handle="move"]').element, 'mousedown', 500, 500);
    mouse(window, 'mousemove', 400, 450);
    mouse(window, 'mouseup', 400, 450);
    expect(calls.commit).toEqual(['Move Cells']);
    const c = effect.value!.texture.items[0]!.cells!;
    expect(c.origin.x).toBeCloseTo(0.4);
    expect(c.origin.y).toBeCloseTo(0.45);
    expect(c.size).toBeGreaterThanOrEqual(MIN_CELL_SIZE);
    expect(c.shape).toBe('squares');
    wrapper.unmount();
  });
});

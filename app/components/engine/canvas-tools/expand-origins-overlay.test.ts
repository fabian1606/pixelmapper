/**
 * EffectCanvasOverlay + several Expand origins: Alt-click adds, Alt-click
 * on an origin handle removes, a selected origin goes with Backspace (before
 * the segment delete gate), dragging an extra origin commits one step.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';
import { computed, defineComponent, h, nextTick, shallowRef } from 'vue';
import { createEffect, createMotionSegment } from '~/utils/effects/defaults';
import type { Effect, MotionSegment } from '~/utils/effects/types';

// ── useActiveEffect stand-in (as in effect-canvas-overlay.test.ts) ───────────

const effect = shallowRef<Effect | null>(null);
const calls = { update: [] as string[], commit: [] as string[], cancel: 0 };
let previewed: Effect | null = null;

vi.mock('~/composables/effects/use-active-effect', () => ({
  useActiveEffect: () => ({
    effect,
    stepsEffect: effect,
    focused: effect,
    groups: computed(() => ({ motion: effect.value ? [effect.value] : [], texture: [] })),
    category: shallowRef('color'),
    fixtures: shallowRef([{ id: 'a', fixturePosition: { x: 0.5, y: 0.5 } }]),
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
vi.mock('~/composables/effects/use-baked-effect-edit', () => ({ useBakedEffectEdit: () => ({ commit: () => true }) }));
vi.mock('./use-pattern-groups', () => ({ usePatternGroups: () => shallowRef([]) }));

const { useEffectEditorStore } = await import('~/stores/effect-editor-store');
const EffectCanvasOverlay = (await import('./EffectCanvasOverlay.vue')).default;

/** Overlay (1 normalized unit = 1000 px) inside a host div. */
function mountOverlay() {
  const Host = defineComponent({
    setup: () => () => h('div', [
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
  return mount(Host, { attachTo: document.body });
}

/** Shows an effect with one selected expand on the Motion tab. */
function showExpand(extra: Partial<MotionSegment> = {}) {
  const seg = createMotionSegment('expand', { origin: { x: 0.5, y: 0.5 }, radius: 0.1, ...extra });
  const e = createEffect('color', 'motion', ['a']);
  e.motion.items = [seg];
  effect.value = e;
  const editor = useEffectEditorStore();
  editor.openEffect(e.id, { steps: ['0'], motion: [seg.id], texture: [] });
  editor.selectTab('motion');
  editor.select('motion', seg.id);
  return { editor, seg };
}

/** Dispatches a left mouse event at viewport px (x, y). */
function mouse(target: EventTarget, type: string, x: number, y: number, altKey = false) {
  target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, altKey }));
}

/** The expand of the stand-in effect. */
const current = () => effect.value!.motion.items[0]!;

beforeEach(() => {
  setActivePinia(createPinia());
  effect.value = null;
  previewed = null;
  calls.update = [];
  calls.commit = [];
  calls.cancel = 0;
});

describe('EffectCanvasOverlay expand origins', () => {
  it('Alt-click on the canvas adds an origin (even with a tool armed) and draws its ring and handle', async () => {
    const { editor } = showExpand();
    editor.setTool('motion', 'point');
    const wrapper = mountOverlay();
    await nextTick();
    mouse(wrapper.find('[data-effect-canvas-overlay]').element, 'mousedown', 200, 300, true);
    expect(calls.update).toEqual(['Add Expand Origin']);
    expect(current().origins).toEqual([{ x: 0.2, y: 0.3 }]);
    await nextTick();
    const handle = wrapper.find('[data-handle="expandOrigin"]');
    expect(handle.exists()).toBe(true);
    // The new origin is selected.
    expect(handle.attributes('data-selected-origin')).toBeDefined();
    wrapper.unmount();
  });

  it('does nothing special in random mode', async () => {
    showExpand({ originMode: 'random', originSeed: 1 });
    const wrapper = mountOverlay();
    await nextTick();
    mouse(wrapper.find('[data-effect-canvas-overlay]').element, 'mousedown', 200, 300, true);
    expect(calls.update).toEqual([]);
    expect(current().origins).toBeUndefined();
    wrapper.unmount();
  });

  it('Alt-click on an origin handle removes it, the main one too', async () => {
    showExpand({ origins: [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.8 }] });
    const wrapper = mountOverlay();
    await nextTick();
    mouse(wrapper.find('[data-origin-index="1"]').element, 'mousedown', 200, 200, true);
    expect(calls.update).toEqual(['Remove Expand Origin']);
    expect(current().origins).toEqual([{ x: 0.8, y: 0.8 }]);
    await nextTick();
    mouse(wrapper.find('[data-handle="origin"]').element, 'mousedown', 500, 500, true);
    expect(current().origin).toEqual({ x: 0.8, y: 0.8 });
    expect(current().origins).toBeUndefined();
    await nextTick();
    // The last origin stays.
    mouse(wrapper.find('[data-handle="origin"]').element, 'mousedown', 800, 800, true);
    expect(calls.update).toHaveLength(2);
    mouse(window, 'mouseup', 800, 800);
    wrapper.unmount();
  });

  it('drags an extra origin with a live preview and one commit; Esc cancels', async () => {
    showExpand({ origins: [{ x: 0.2, y: 0.2 }] });
    const wrapper = mountOverlay();
    await nextTick();
    mouse(wrapper.find('[data-origin-index="1"]').element, 'mousedown', 200, 200);
    mouse(window, 'mousemove', 300, 400);
    mouse(window, 'mouseup', 300, 400);
    expect(calls.commit).toEqual(['Move Expand Origin']);
    expect(current().origins).toEqual([{ x: 0.3, y: 0.4 }]);
    await nextTick();
    mouse(wrapper.find('[data-origin-index="1"]').element, 'mousedown', 300, 400);
    mouse(window, 'mousemove', 600, 600);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(calls.cancel).toBe(1);
    expect(current().origins).toEqual([{ x: 0.3, y: 0.4 }]);
    wrapper.unmount();
  });

  it('a clicked origin is selected and Backspace removes it before the segment delete', async () => {
    showExpand({ origins: [{ x: 0.2, y: 0.2 }] });
    const wrapper = mountOverlay();
    const segmentDelete = vi.fn();
    document.addEventListener('keydown', segmentDelete);
    await nextTick();
    mouse(wrapper.find('[data-origin-index="1"]').element, 'mousedown', 200, 200);
    mouse(window, 'mouseup', 200, 200);
    await nextTick();
    expect(wrapper.find('[data-origin-index="1"]').attributes('data-selected-origin')).toBeDefined();
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }));
    expect(calls.update).toEqual(['Remove Expand Origin']);
    expect(current().origins).toBeUndefined();
    expect(segmentDelete).not.toHaveBeenCalled();
    // Without a selected origin the key passes on.
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }));
    expect(segmentDelete).toHaveBeenCalledTimes(1);
    document.removeEventListener('keydown', segmentDelete);
    wrapper.unmount();
  });
});

/**
 * EffectCanvasOverlay + CanvasToolbar: pointer gating (rules 6, 13), glyph
 * selection (rule 5), creation gestures (rules 14–16), handle drags with
 * live preview / one commit (rule 10) and Esc (rule 7).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';
import { computed, defineComponent, h, nextTick, shallowRef } from 'vue';
import { createEffect, createMotionSegment } from '~/utils/effects/defaults';
import type { Effect } from '~/utils/effects/types';

// ── useActiveEffect stand-in ─────────────────────────────────────────────────

const effect = shallowRef<Effect | null>(null);
const calls = { update: [] as string[], preview: 0, commit: [] as string[], cancel: 0 };
let previewed: Effect | null = null;

vi.mock('~/composables/effects/use-active-effect', () => ({
  useActiveEffect: () => ({
    effect,
    stepsEffect: effect,
    focused: effect,
    groups: computed(() => ({ motion: effect.value ? [effect.value] : [], texture: effect.value ? [effect.value] : [] })),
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
      calls.preview++;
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

/** Baked edits (gradient create / delete-to-solid): recorded, applied to the stand-in effect. */
const bakedCalls: { description: string; solid: unknown }[] = [];
vi.mock('~/composables/effects/use-baked-effect-edit', () => ({
  useBakedEffectEdit: () => ({
    commit: (mutator: (e: Effect) => { effect: Effect; solid?: unknown }, description: string) => {
      const out = mutator(effect.value ?? createEffect('color', 'motion', ['a']));
      effect.value = out.effect;
      bakedCalls.push({ description, solid: out.solid ?? null });
      return true;
    },
  }),
}));

/** Sidebar groups (no engine store in these tests). */
vi.mock('./use-pattern-groups', () => ({ usePatternGroups: () => shallowRef([]) }));

const { useEffectEditorStore } = await import('~/stores/effect-editor-store');
const EffectCanvasOverlay = (await import('./EffectCanvasOverlay.vue')).default;
const CanvasToolbar = (await import('./CanvasToolbar.vue')).default;

/** Overlay inside a parent that records presses reaching the canvas below. */
function mountOverlay(extra: Record<string, unknown> = {}) {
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
        ...extra,
      }),
    ]),
  });
  const wrapper = mount(Host, { attachTo: document.body });
  return { wrapper, parentDown };
}

/** Shows effect `e` in the editor on `tab`, with its element ids reported. */
function showEffect(e: Effect, tab: 'steps' | 'motion' | 'texture') {
  effect.value = e;
  const editor = useEffectEditorStore();
  editor.openEffect(e.id, { steps: ['0'], motion: e.motion.items.map(s => s.id), texture: e.texture.items.map(t => t.id) });
  editor.selectTab(tab);
  return editor;
}

/** Dispatches a mouse event at viewport px (x, y). */
function mouse(target: EventTarget, type: string, x: number, y: number) {
  target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 }));
}

beforeEach(() => {
  setActivePinia(createPinia());
  effect.value = null;
  previewed = null;
  calls.update = [];
  calls.preview = 0;
  calls.commit = [];
  calls.cancel = 0;
  bakedCalls.length = 0;
});

describe('EffectCanvasOverlay member mode', () => {
  it('lets member mode take a fixture click before the element selection is cleared', async () => {
    const seg = createMotionSegment('expand', { origin: { x: 0.5, y: 0.5 }, radius: 0.1 });
    const e = createEffect('color', 'motion', ['a']);
    e.motion.items = [seg];
    const editor = showEffect(e, 'motion');
    editor.select('motion', seg.id);
    // The toggle runs while the segment is still selected (its effect focused).
    const seen: (string | null)[] = [];
    const memberToggle = vi.fn(() => {
      seen.push(editor.selection?.id ?? null);
      return true;
    });
    const onFixtureClick = vi.fn();
    const { wrapper } = mountOverlay({ hitTestFixture: () => 'b', memberToggle, onFixtureClick });
    await nextTick();
    mouse(wrapper.find('[data-effect-canvas-overlay]').element, 'mousedown', 20, 20);
    expect(memberToggle).toHaveBeenCalledWith('b');
    expect(seen).toEqual([seg.id]);
    expect(editor.selection).toEqual({ layer: 'motion', id: seg.id });
    expect(onFixtureClick).not.toHaveBeenCalled();
    wrapper.unmount();
  });
});

describe('EffectCanvasOverlay gating', () => {
  it('lets presses through to the fixtures in the Steps tab', async () => {
    showEffect(createEffect('color', 'motion', ['a']), 'steps');
    const { wrapper } = mountOverlay();
    await nextTick();
    expect(wrapper.find('[data-effect-canvas-overlay]').classes()).toContain('pointer-events-none');
    wrapper.unmount();
  });

  it('keeps presses away from the fixtures in the Motion tab and clears only the element selection', async () => {
    const seg = createMotionSegment('expand', { origin: { x: 0.5, y: 0.5 }, radius: 0.1 });
    const e = createEffect('color', 'motion', ['a']);
    e.motion.items = [seg];
    const editor = showEffect(e, 'motion');
    editor.select('motion', seg.id);
    const { wrapper, parentDown } = mountOverlay();
    await nextTick();
    const layer = wrapper.find('[data-effect-canvas-overlay]');
    expect(layer.classes()).toContain('pointer-events-auto');
    mouse(layer.element, 'mousedown', 20, 20);
    expect(parentDown).not.toHaveBeenCalled();
    expect(editor.selection).toBeNull();
    // The panel stays on the effect (no fixture-selection change could reach it).
    expect(editor.effectId).toBe(e.id);
    wrapper.unmount();
  });

  it('owns the pointer in the Texture tab too, without glyphs', async () => {
    const e = createEffect('color', 'motion', ['a']);
    e.motion.items = [createMotionSegment('travel')];
    showEffect(e, 'texture');
    const { wrapper, parentDown } = mountOverlay();
    await nextTick();
    expect(wrapper.findAll('[data-segment]')).toHaveLength(0);
    mouse(wrapper.find('[data-effect-canvas-overlay]').element, 'mousedown', 5, 5);
    expect(parentDown).not.toHaveBeenCalled();
    wrapper.unmount();
  });
});

describe('EffectCanvasOverlay glyphs', () => {
  it('draws the selected segment strong with handles and the others faded and clickable', async () => {
    const a = createMotionSegment('travel', { start: 0, end: 0.5 });
    const b = createMotionSegment('expand', { start: 0.5, end: 1, radius: 0.1 });
    const e = createEffect('color', 'motion', ['a']);
    e.motion.items = [a, b];
    const editor = showEffect(e, 'motion');
    editor.select('motion', b.id);
    const { wrapper } = mountOverlay();
    await nextTick();
    const ga = wrapper.find(`[data-segment="${a.id}"]`);
    const gb = wrapper.find(`[data-segment="${b.id}"]`);
    expect(ga.attributes('opacity')).toBe('0.35');
    expect(ga.findAll('[data-handle]')).toHaveLength(0);
    expect(gb.attributes('opacity')).toBe('1');
    expect(gb.findAll('[data-handle]').map(x => x.attributes('data-handle'))).toEqual(['origin', 'radius']);
    // Rule 5: clicking the faded glyph selects it.
    mouse(ga.element, 'mousedown', 0, 500);
    expect(editor.selection).toEqual({ layer: 'motion', id: a.id });
    wrapper.unmount();
  });

  it('hides a front segment in top and shows it (with handles) in front', async () => {
    const { useCanvasViewStore } = await import('~/stores/canvas-view-store');
    const front = createMotionSegment('travel', { id: 's-front', view: 'front', origin: { x: 0.1, y: -0.2 }, target: { x: 0.9, y: -0.2 } });
    const top = createMotionSegment('travel', { id: 's-top', row: 1 });
    const e = createEffect('color', 'motion', ['a']);
    e.motion.items = [front, top];
    const editor = showEffect(e, 'motion');
    editor.select('motion', 's-front');
    const { wrapper } = mountOverlay();
    await nextTick();
    // Top: the front segment is not drawn even though it is selected.
    expect(wrapper.find('[data-segment="s-front"]').exists()).toBe(false);
    expect(wrapper.find('[data-segment="s-top"]').exists()).toBe(true);
    // The overlay still owns the pointer (tools work in every face).
    expect(wrapper.find('[data-effect-canvas-overlay]').classes()).toContain('pointer-events-auto');
    useCanvasViewStore().setFace('front');
    await nextTick();
    expect(wrapper.find('[data-segment="s-top"]').exists()).toBe(false);
    expect(wrapper.find('[data-segment="s-front"]').findAll('[data-handle]').length).toBeGreaterThan(0);
    wrapper.unmount();
  });

  it('previews a handle drag live and commits once on release', async () => {
    const seg = createMotionSegment('expand', { origin: { x: 0.5, y: 0.5 }, radius: 0.1 });
    const e = createEffect('color', 'motion', ['a']);
    e.motion.items = [seg];
    const editor = showEffect(e, 'motion');
    editor.select('motion', seg.id);
    const { wrapper } = mountOverlay();
    await nextTick();
    mouse(wrapper.find('[data-handle="radius"]').element, 'mousedown', 600, 500);
    mouse(window, 'mousemove', 700, 500);
    mouse(window, 'mousemove', 800, 500);
    expect(calls.preview).toBe(2);
    expect(calls.commit).toHaveLength(0);
    mouse(window, 'mouseup', 800, 500);
    expect(calls.commit).toEqual(['Change Expand Radius']);
    expect(effect.value!.motion.items[0]!.radius).toBeCloseTo(0.3);
    wrapper.unmount();
  });

  it('cancels a handle drag with Esc (rule 7)', async () => {
    const seg = createMotionSegment('expand', { origin: { x: 0.5, y: 0.5 }, radius: 0.1 });
    const e = createEffect('color', 'motion', ['a']);
    e.motion.items = [seg];
    const editor = showEffect(e, 'motion');
    editor.select('motion', seg.id);
    const { wrapper } = mountOverlay();
    await nextTick();
    mouse(wrapper.find('[data-handle="origin"]').element, 'mousedown', 500, 500);
    mouse(window, 'mousemove', 300, 300);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(calls.cancel).toBe(1);
    mouse(window, 'mouseup', 300, 300);
    expect(calls.commit).toHaveLength(0);
    // Selection survives the cancel; a second Esc clears it.
    expect(editor.selection).not.toBeNull();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(editor.selection).toBeNull();
    expect(editor.effectId).toBe(e.id);
    wrapper.unmount();
  });
});

describe('EffectCanvasOverlay gestures (rules 14–16)', () => {
  it('creates a travel from a dragged arrow, selects it and falls back to Select', async () => {
    const editor = showEffect(createEffect('color', 'motion', ['a']), 'motion');
    editor.setTool('motion', 'arrow');
    const { wrapper } = mountOverlay();
    await nextTick();
    const layer = wrapper.find('[data-effect-canvas-overlay]');
    mouse(layer.element, 'mousedown', 100, 500);
    mouse(window, 'mousemove', 900, 500);
    await nextTick();
    expect(wrapper.find('[data-draft-arrow]').exists()).toBe(true);
    mouse(window, 'mouseup', 900, 500);
    await nextTick();
    const seg = effect.value!.motion.items[0]!;
    expect(seg.kind).toBe('travel');
    expect(seg.origin).toEqual({ x: 0.1, y: 0.5 });
    expect(seg.target).toEqual({ x: 0.9, y: 0.5 });
    expect(calls.update).toEqual(['Add Travel']);
    expect(editor.selection).toEqual({ layer: 'motion', id: seg.id });
    expect(editor.activeTool).toBe('select');
    // Defaults show the handles right away (start, tip, spot width).
    expect(wrapper.find(`[data-segment="${seg.id}"]`).findAll('[data-handle]').map(h => h.attributes('data-handle'))).toEqual(['width', 'origin', 'target']);
    wrapper.unmount();
  });

  it('gives a gesture-created segment the current canvas face (view per element)', async () => {
    const { useCanvasViewStore } = await import('~/stores/canvas-view-store');
    const e = createEffect('color', 'motion', ['a']);
    // A top pattern exists already; the new travel is drawn in front.
    e.motion.items = [createMotionSegment('pattern', { id: 'p-top' })];
    const editor = showEffect(e, 'motion');
    useCanvasViewStore().setFace('front');
    editor.setTool('motion', 'arrow');
    const { wrapper } = mountOverlay();
    await nextTick();
    const layer = wrapper.find('[data-effect-canvas-overlay]');
    mouse(layer.element, 'mousedown', 100, -100);
    mouse(window, 'mousemove', 900, -100);
    mouse(window, 'mouseup', 900, -100);
    await nextTick();
    const added = effect.value!.motion.items.find(s => s.id !== 'p-top')!;
    expect(added.kind).toBe('travel');
    expect(added.view).toBe('front');
    expect(effect.value!.motion.items.find(s => s.id === 'p-top')!.view).toBeUndefined();
    // In front only the new segment is drawn; the top pattern is not.
    expect(wrapper.find(`[data-segment="${added.id}"]`).exists()).toBe(true);
    expect(wrapper.find('[data-segment="p-top"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('stores no view for a segment drawn in top', async () => {
    const editor = showEffect(createEffect('color', 'motion', ['a']), 'motion');
    editor.setTool('motion', 'arrow');
    const { wrapper } = mountOverlay();
    await nextTick();
    const layer = wrapper.find('[data-effect-canvas-overlay]');
    mouse(layer.element, 'mousedown', 100, 500);
    mouse(window, 'mousemove', 900, 500);
    mouse(window, 'mouseup', 900, 500);
    await nextTick();
    expect('view' in effect.value!.motion.items[0]!).toBe(false);
    wrapper.unmount();
  });

  it('keeps the Arrow armed after a plain click', async () => {
    const editor = showEffect(createEffect('color', 'motion', ['a']), 'motion');
    editor.setTool('motion', 'arrow');
    const { wrapper } = mountOverlay();
    await nextTick();
    const layer = wrapper.find('[data-effect-canvas-overlay]');
    mouse(layer.element, 'mousedown', 100, 500);
    mouse(window, 'mouseup', 101, 500);
    expect(effect.value!.motion.items).toHaveLength(0);
    expect(editor.activeTool).toBe('arrow');
    wrapper.unmount();
  });

  it('creates an expand with a click of the Point tool', async () => {
    const editor = showEffect(createEffect('color', 'motion', ['a']), 'motion');
    editor.setTool('motion', 'point');
    const { wrapper } = mountOverlay();
    await nextTick();
    mouse(wrapper.find('[data-effect-canvas-overlay]').element, 'mousedown', 300, 500);
    mouse(window, 'mouseup', 300, 500);
    const seg = effect.value!.motion.items[0]!;
    expect(seg.kind).toBe('expand');
    expect(seg.radius).toBeCloseTo(0.2);
    expect(editor.selection?.id).toBe(seg.id);
    wrapper.unmount();
  });

  it('caps a new expand radius so ring and size handle stay on the visible canvas', async () => {
    showEffect(createEffect('color', 'motion', ['a']), 'motion');
    useEffectEditorStore().setTool('motion', 'point');
    const { wrapper } = mountOverlay();
    await nextTick();
    // Reach to the fixture would be 0.4; the left edge is 100 px away (12 px margin).
    mouse(wrapper.find('[data-effect-canvas-overlay]').element, 'mousedown', 100, 500);
    mouse(window, 'mouseup', 100, 500);
    expect(effect.value!.motion.items[0]!.radius).toBeCloseTo(0.088);
    // Near the panel (right 356 px of the 1000 px canvas): the ring ends before it.
    useEffectEditorStore().setTool('motion', 'point');
    mouse(wrapper.find('[data-effect-canvas-overlay]').element, 'mousedown', 600, 500);
    mouse(window, 'mouseup', 600, 500);
    const r = effect.value!.motion.items[1]!.radius!;
    expect(600 + r * 1000).toBeLessThanOrEqual(1000 - 356);
    wrapper.unmount();
  });
});

describe('CanvasToolbar (4A)', () => {
  it('shows the alignment tools only for a multi-selection while no effect is shown', () => {
    const one = mount(CanvasToolbar, { props: { selectionCount: 1 } });
    expect(one.find('[data-canvas-toolbar]').exists()).toBe(false);
    const two = mount(CanvasToolbar, { props: { selectionCount: 2 } });
    expect(two.find('[title="Smart Grid"]').exists()).toBe(true);
  });

  it('shows the active tab tools and arms a tool in primary', async () => {
    const editor = showEffect(createEffect('color', 'motion', ['a']), 'motion');
    const wrapper = mount(CanvasToolbar, { props: { selectionCount: 1 } });
    expect(wrapper.findAll('[data-tool]').map(b => b.attributes('data-tool'))).toEqual(['select', 'arrow', 'point', 'rotate', 'pattern', 'pulse']);
    expect(wrapper.find('[data-tool="arrow"]').attributes('title')).toBe('Arrow · drag to add Travel');
    await wrapper.find('[data-tool="arrow"]').trigger('click');
    expect(editor.activeTool).toBe('arrow');
    expect(wrapper.find('[data-tool="arrow"]').classes()).toContain('text-primary');
  });

  it('runs Pulse as a one-shot in the Motion tab', async () => {
    const editor = showEffect(createEffect('color', 'motion', ['a']), 'motion');
    const wrapper = mount(CanvasToolbar, { props: { selectionCount: 1 } });
    await wrapper.find('[data-tool="pulse"]').trigger('click');
    expect(wrapper.emitted('one-shot')).toEqual([['motion', 'pulse']]);
    expect(editor.activeTool).toBe('select');
  });

  it('runs Noise, Sparkle and Strobe as one-shots in the Texture tab', async () => {
    const editor = showEffect(createEffect('color', 'motion', ['a']), 'texture');
    const wrapper = mount(CanvasToolbar, { props: { selectionCount: 1 } });
    for (const tool of ['noise', 'sparkle', 'strobe']) await wrapper.find(`[data-tool="${tool}"]`).trigger('click');
    expect(wrapper.emitted('one-shot')).toEqual([['texture', 'noise'], ['texture', 'sparkle'], ['texture', 'strobe']]);
    // One-shot tools never stay armed.
    expect(editor.activeTool).toBe('select');
  });

  it('keeps the effect tools in every view face (view per element)', async () => {
    const { useCanvasViewStore } = await import('~/stores/canvas-view-store');
    const e = createEffect('color', 'motion', ['a']);
    e.motion.items = [createMotionSegment('travel')];
    showEffect(e, 'motion');
    const wrapper = mount(CanvasToolbar, { props: { selectionCount: 1 } });
    expect(wrapper.find('[data-tool]').exists()).toBe(true);
    // The segment computes in top; the canvas turns to the front face: tools stay.
    useCanvasViewStore().setFace('front');
    await nextTick();
    expect(wrapper.find('[data-tool]').exists()).toBe(true);
  });

  it('has the fixed TB-A width in every tab', async () => {
    const editor = showEffect(createEffect('color', 'motion', ['a']), 'steps');
    const wrapper = mount(CanvasToolbar, { props: { selectionCount: 1 } });
    expect(wrapper.find('[data-canvas-toolbar]').attributes('style')).toContain('width: 211px');
    expect(wrapper.findAll('[data-tool]').map(b => b.attributes('data-tool'))).toEqual(['select', 'gradient']);
    editor.selectTab('texture');
    await nextTick();
    expect(wrapper.find('[data-canvas-toolbar]').attributes('style')).toContain('width: 211px');
  });
});

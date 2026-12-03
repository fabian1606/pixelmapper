/**
 * EffectCanvasOverlay, Phase 5 (plan §4.6): Gradient tool and gradient
 * overlay (Steps), Pattern tool, numbers and the Reassign session (Motion),
 * the spot width handle (FR-C) and texture areas (Texture).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';
import { computed, defineComponent, h, nextTick, shallowRef } from 'vue';
import { createEffect, createMotionSegment, createTexture } from '~/utils/effects/defaults';
import { setPatternLine } from '~/utils/effects/pattern';
import type { Effect, StepGradient } from '~/utils/effects/types';

// ── useActiveEffect / baked edit stand-ins ───────────────────────────────────

const effect = shallowRef<Effect | null>(null);
/** Effect fixtures (normalized positions). */
const fixtures = shallowRef<{ id: string; fixturePosition: { x: number; y: number }; channels: never[] }[]>([]);
const calls = { update: [] as string[], commit: [] as string[], cancel: 0, baked: [] as { description: string; solid: unknown }[] };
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
  useBakedEffectEdit: () => ({
    commit: (mutator: (e: Effect) => { effect: Effect; solid?: unknown }, description: string) => {
      const out = mutator(effect.value!);
      effect.value = out.effect;
      calls.baked.push({ description, solid: out.solid ?? null });
      return true;
    },
  }),
}));

vi.mock('./use-pattern-groups', () => ({ usePatternGroups: () => shallowRef([]) }));

const { useEffectEditorStore } = await import('~/stores/effect-editor-store');
const EffectCanvasOverlay = (await import('./EffectCanvasOverlay.vue')).default;

/** Overlay (1000 px canvas = world) inside a parent that records presses reaching the canvas. */
function mountOverlay(hitTestFixture?: (x: number, y: number) => string | null) {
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
        hitTestFixture,
      }),
    ]),
  });
  return { wrapper: mount(Host, { attachTo: document.body }), parentDown };
}

/** Shows effect `e` on `tab` with its element ids reported (steps 0 and 1). */
function showEffect(e: Effect, tab: 'steps' | 'motion' | 'texture') {
  effect.value = e;
  const editor = useEffectEditorStore();
  editor.openEffect(e.id, { steps: ['0', '1'], motion: e.motion.items.map(s => s.id), texture: e.texture.items.map(t => t.id) });
  editor.selectTab(tab);
  return editor;
}

/** Mouse event at viewport px. */
function mouse(target: EventTarget, type: string, x: number, y: number, init: MouseEventInit = {}) {
  target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, ...init }));
}

/** Key press on the document. */
function key(k: string) {
  const ev = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true });
  document.body.dispatchEvent(ev);
  return ev;
}

/** A three-stop gradient on step 0 from (0.1, 0.5) to (0.9, 0.5). */
function gradient(stops = 3): StepGradient {
  const all = [
    { pos: 0, values: { RED: 0, GREEN: 0, BLUE: 255 } },
    { pos: 0.5, values: { RED: 255, GREEN: 0, BLUE: 0 } },
    { pos: 1, values: { RED: 255, GREEN: 255, BLUE: 255 } },
  ];
  return { stepIndex: 0, from: { x: 0.1, y: 0.5 }, to: { x: 0.9, y: 0.5 }, stops: stops === 3 ? all : [all[0]!, all[2]!], fixtureIds: ['a'] };
}

beforeEach(() => {
  setActivePinia(createPinia());
  effect.value = null;
  previewed = null;
  fixtures.value = [{ id: 'a', fixturePosition: { x: 0.5, y: 0.5 }, channels: [] }];
  calls.update = [];
  calls.commit = [];
  calls.cancel = 0;
  calls.baked = [];
});

// ── Gradient ─────────────────────────────────────────────────────────────────

describe('Gradient tool + overlay (Steps tab)', () => {
  it('takes the drag without touching the fixture selection, creates the gradient as one baked step', async () => {
    const editor = showEffect(createEffect('color', 'motion', ['a']), 'steps');
    editor.select('steps', '0');
    editor.setTool('steps', 'gradient');
    const { wrapper, parentDown } = mountOverlay();
    await nextTick();
    const layer = wrapper.find('[data-effect-canvas-overlay]');
    expect(layer.classes()).toContain('pointer-events-auto');
    mouse(layer.element, 'mousedown', 100, 500);
    mouse(window, 'mousemove', 900, 500);
    mouse(window, 'mouseup', 900, 500);
    await nextTick();
    expect(parentDown).not.toHaveBeenCalled();
    expect(calls.baked.map(c => c.description)).toEqual(['Add Gradient']);
    const g = effect.value!.gradients![0]!;
    expect(g).toMatchObject({ stepIndex: 0, from: { x: 0.1, y: 0.5 }, to: { x: 0.9, y: 0.5 }, fixtureIds: ['a'] });
    expect(editor.activeTool).toBe('select');
    expect(wrapper.find('[data-gradient-overlay]').exists()).toBe(true);
    wrapper.unmount();
  });

  it('re-dragging on a gradient step only moves the line (stops kept)', async () => {
    const e = createEffect('color', 'motion', ['a']);
    e.gradients = [gradient()];
    const editor = showEffect(e, 'steps');
    editor.select('steps', '0');
    editor.setTool('steps', 'gradient');
    const { wrapper } = mountOverlay();
    await nextTick();
    mouse(wrapper.find('[data-effect-canvas-overlay]').element, 'mousedown', 500, 100);
    mouse(window, 'mousemove', 500, 900);
    mouse(window, 'mouseup', 500, 900);
    expect(calls.baked).toEqual([]);
    expect(calls.update).toEqual(['Move Gradient Line']);
    expect(effect.value!.gradients![0]!.from).toEqual({ x: 0.5, y: 0.1 });
    expect(effect.value!.gradients![0]!.stops).toHaveLength(3);
    wrapper.unmount();
  });

  it('draws a gradient in the current face and hides it in other faces (view per element)', async () => {
    const { useCanvasViewStore } = await import('~/stores/canvas-view-store');
    const view = useCanvasViewStore();
    const editor = showEffect(createEffect('color', 'motion', ['a']), 'steps');
    editor.select('steps', '0');
    editor.setTool('steps', 'gradient');
    view.setFace('front');
    const { wrapper } = mountOverlay();
    await nextTick();
    // Side face: heights are negative v (above the floor).
    mouse(wrapper.find('[data-effect-canvas-overlay]').element, 'mousedown', 100, -300);
    mouse(window, 'mousemove', 900, -300);
    mouse(window, 'mouseup', 900, -300);
    await nextTick();
    expect(effect.value!.gradients![0]!.view).toBe('front');
    expect(wrapper.find('[data-gradient-overlay]').exists()).toBe(true);
    view.setFace('top');
    await nextTick();
    expect(wrapper.find('[data-gradient-overlay]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('shows end handles in their stop colors, a dot per middle stop and a yellow ring on the selected stop', async () => {
    const e = createEffect('color', 'motion', ['a']);
    e.gradients = [gradient()];
    const editor = showEffect(e, 'steps');
    editor.select('steps', '0');
    const { wrapper } = mountOverlay();
    await nextTick();
    // Select tool: the layer lets presses through, the gradient itself is clickable.
    expect(wrapper.find('[data-effect-canvas-overlay]').classes()).toContain('pointer-events-none');
    expect(wrapper.find('[data-gradient-end="from"]').attributes('fill')).toBe('rgb(0, 0, 255)');
    expect(wrapper.findAll('[data-gradient-stop]')).toHaveLength(1);
    mouse(wrapper.find('[data-gradient-stop="1"]').element, 'mousedown', 500, 500);
    mouse(window, 'mouseup', 500, 500);
    await nextTick();
    expect(editor.selectedGradientStop).toBe(1);
    expect(wrapper.find(`circle[stroke="#fac724"]`).exists()).toBe(true);
    // Not shown on another step.
    editor.select('steps', '1');
    await nextTick();
    expect(wrapper.find('[data-gradient-overlay]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('drags a stop along the line and a line end, one undo step each', async () => {
    const e = createEffect('color', 'motion', ['a']);
    e.gradients = [gradient()];
    const editor = showEffect(e, 'steps');
    editor.select('steps', '0');
    const { wrapper, parentDown } = mountOverlay();
    await nextTick();
    mouse(wrapper.find('[data-gradient-stop="1"]').element, 'mousedown', 500, 500);
    mouse(window, 'mousemove', 300, 540);
    mouse(window, 'mouseup', 300, 540);
    expect(effect.value!.gradients![0]!.stops[1]!.pos).toBeCloseTo(0.25);
    mouse(wrapper.find('[data-gradient-end="to"]').element, 'mousedown', 900, 500);
    mouse(window, 'mousemove', 900, 200);
    mouse(window, 'mouseup', 900, 200);
    expect(effect.value!.gradients![0]!.to).toEqual({ x: 0.9, y: 0.2 });
    expect(calls.commit).toEqual(['Move Gradient Stop', 'Move Gradient Line']);
    expect(parentDown).not.toHaveBeenCalled();
    expect(editor.selectedGradientStop).toBe(2);
    wrapper.unmount();
  });

  it('double-click on the line adds a stop and selects it', async () => {
    const e = createEffect('color', 'motion', ['a']);
    e.gradients = [gradient(2)];
    const editor = showEffect(e, 'steps');
    editor.select('steps', '0');
    const { wrapper } = mountOverlay();
    await nextTick();
    mouse(wrapper.find('[data-gradient-line]').element, 'dblclick', 300, 500);
    expect(calls.update).toEqual(['Add Gradient Stop']);
    expect(effect.value!.gradients![0]!.stops.map(s => s.pos)).toEqual([0, 0.25, 1]);
    expect(editor.selectedGradientStop).toBe(1);
    wrapper.unmount();
  });

  it('Backspace deletes the selected stop; the last but one turns the step solid (baked edit)', async () => {
    const e = createEffect('color', 'motion', ['a']);
    e.gradients = [gradient()];
    const editor = showEffect(e, 'steps');
    editor.select('steps', '0');
    const { wrapper } = mountOverlay();
    await nextTick();
    editor.setGradientStop(1);
    const ev = key('Backspace');
    expect(ev.defaultPrevented).toBe(true);
    expect(calls.update).toEqual(['Delete Gradient Stop']);
    expect(effect.value!.gradients![0]!.stops).toHaveLength(2);
    editor.setGradientStop(0);
    key('Delete');
    expect(effect.value!.gradients).toBeUndefined();
    expect(calls.baked).toEqual([{ description: 'Delete Gradient Stop', solid: { stepIndex: 0, values: { RED: 255, GREEN: 255, BLUE: 255 }, fixtureIds: ['a'] } }]);
    // Without a selected stop the key is not ours (fixture delete stays).
    expect(key('Backspace').defaultPrevented).toBe(false);
    wrapper.unmount();
  });
});

// ── Pattern ──────────────────────────────────────────────────────────────────

describe('Pattern tool, numbers and Reassign (Motion tab)', () => {
  beforeEach(() => {
    fixtures.value = [0.2, 0.4, 0.6, 0.8].map((x, i) => ({ id: `f${i}`, fixturePosition: { x, y: 0.5 }, channels: [] }));
  });

  it('drags a line into a new pattern segment and shows its numbers (1-2-1-2)', async () => {
    const editor = showEffect(createEffect('color', 'motion', ['f0', 'f1', 'f2', 'f3']), 'motion');
    editor.setTool('motion', 'pattern');
    const { wrapper } = mountOverlay();
    await nextTick();
    mouse(wrapper.find('[data-effect-canvas-overlay]').element, 'mousedown', 100, 700);
    mouse(window, 'mousemove', 900, 700);
    await nextTick();
    expect(wrapper.find('[data-draft-arrow]').exists()).toBe(true);
    mouse(window, 'mouseup', 900, 700);
    await nextTick();
    const seg = effect.value!.motion.items[0]!;
    expect(seg.kind).toBe('pattern');
    expect(calls.update).toEqual(['Add Pattern']);
    expect(editor.selection).toEqual({ layer: 'motion', id: seg.id });
    expect(wrapper.findAll('[data-pattern-number]').map(b => b.text())).toEqual(['1', '2', '1', '2']);
    // Dashed line with start handle and arrow tip.
    expect(wrapper.find(`[data-segment="${seg.id}"] [data-handle="lineFrom"]`).exists()).toBe(true);
    expect(wrapper.find(`[data-segment="${seg.id}"] [data-handle="lineTo"]`).exists()).toBe(true);
    // Numbers only while selected.
    editor.clearSelection();
    await nextTick();
    expect(wrapper.findAll('[data-pattern-number]')).toHaveLength(0);
    wrapper.unmount();
  });

  /** Effect with a selected pattern segment and a running Reassign session. */
  async function session(hit?: (x: number, y: number) => string | null) {
    const seg = setPatternLine(createMotionSegment('pattern'), { x: 0.1, y: 0.5 }, { x: 0.9, y: 0.5 });
    const e = createEffect('color', 'motion', ['f0', 'f1', 'f2', 'f3']);
    e.motion.items = [seg];
    const editor = showEffect(e, 'motion');
    editor.startReassign(seg.id);
    const mounted = mountOverlay(hit);
    await nextTick();
    return { seg, editor, ...mounted };
  }

  it('hides the old numbers and the line, shows the hint, numbers clicked fixtures in yellow', async () => {
    const { seg, editor, wrapper, parentDown } = await session();
    expect(wrapper.find('[data-reassign-hint]').text()).toBe('Click fixtures in order · Shift-click = same step · or draw a line');
    expect(wrapper.findAll('[data-pattern-number]')).toHaveLength(0);
    expect(wrapper.find(`[data-segment="${seg.id}"]`).exists()).toBe(false);
    const layer = wrapper.find('[data-effect-canvas-overlay]').element;
    for (const [x, shift] of [[800, false], [600, true], [200, false]] as const) {
      mouse(layer, 'mousedown', x, 500, { shiftKey: shift });
      mouse(window, 'mouseup', x, 500);
    }
    await nextTick();
    expect(parentDown).not.toHaveBeenCalled();
    expect(editor.reassign?.ranks).toEqual({ f3: 0, f2: 0, f0: 1 });
    const badges = wrapper.findAll('[data-pattern-number]');
    expect(badges.map(b => [b.attributes('data-pattern-number'), b.text()])).toEqual([['f0', '2'], ['f2', '1'], ['f3', '1']]);
    expect(badges.every(b => b.attributes('data-reassign') !== undefined)).toBe(true);
    // Enter ends the session: one undo step with the ranks.
    key('Enter');
    await nextTick();
    expect(editor.reassign).toBeNull();
    expect(calls.update).toEqual(['Reassign Order']);
    expect(effect.value!.motion.items[0]!.pattern!.ranks).toEqual({ f3: 0, f2: 0, f0: 1 });
    expect(editor.selection).toEqual({ layer: 'motion', id: seg.id });
    wrapper.unmount();
  });

  it('uses the canvas hit test for clicks and ends with Esc without clearing the selection', async () => {
    const { editor, wrapper } = await session(() => 'f1');
    mouse(wrapper.find('[data-effect-canvas-overlay]').element, 'mousedown', 10, 10);
    mouse(window, 'mouseup', 10, 10);
    expect(editor.reassign?.ranks).toEqual({ f1: 0 });
    key('Escape');
    expect(editor.reassign).toBeNull();
    expect(editor.selection).not.toBeNull();
    expect(effect.value!.motion.items[0]!.pattern!.ranks).toEqual({ f1: 0 });
    wrapper.unmount();
  });

  it('a drawn line orders by projection and ends the session (ranks dropped)', async () => {
    const { editor, wrapper } = await session();
    const layer = wrapper.find('[data-effect-canvas-overlay]').element;
    mouse(layer, 'mousedown', 800, 500);
    mouse(window, 'mouseup', 800, 500);
    mouse(layer, 'mousedown', 900, 300);
    mouse(window, 'mousemove', 100, 300);
    mouse(window, 'mouseup', 100, 300);
    expect(editor.reassign).toBeNull();
    expect(calls.update).toEqual(['Reassign Order']);
    const p = effect.value!.motion.items[0]!.pattern!;
    expect(p.line).toEqual({ from: { x: 0.9, y: 0.3 }, to: { x: 0.1, y: 0.3 } });
    expect(p.ranks).toBeUndefined();
    wrapper.unmount();
  });
});

// ── Spot width ───────────────────────────────────────────────────────────────

describe('spot width handle (FR-C)', () => {
  it('dragging the handle into the rig makes a spot, out again a band', async () => {
    fixtures.value = [[0.3, 0.3], [0.7, 0.7]].map(([x, y], i) => ({ id: `f${i}`, fixturePosition: { x: x!, y: y! }, channels: [] }));
    const seg = createMotionSegment('travel', { origin: { x: 0.2, y: 0.5 }, target: { x: 0.8, y: 0.5 } });
    const e = createEffect('color', 'motion', ['f0', 'f1']);
    e.motion.items = [seg];
    const editor = showEffect(e, 'motion');
    editor.select('motion', seg.id);
    const { wrapper } = mountOverlay();
    await nextTick();
    const handle = wrapper.find('[data-handle="width"]');
    expect(handle.find('title').text()).toBe('Width · drag in for a spot');
    expect(handle.attributes('data-spot')).toBeUndefined();
    mouse(handle.element, 'mousedown', 500, 200);
    mouse(window, 'mousemove', 500, 450);
    mouse(window, 'mouseup', 500, 450);
    await nextTick();
    expect(effect.value!.motion.items[0]!.width).toBeCloseTo(0.1);
    expect(calls.commit).toEqual(['Change Spot Width']);
    expect(wrapper.findAll('[data-spot-edge]')).toHaveLength(2);
    mouse(wrapper.find('[data-handle="width"]').element, 'mousedown', 500, 450);
    mouse(window, 'mousemove', 500, 50);
    mouse(window, 'mouseup', 500, 50);
    await nextTick();
    expect(effect.value!.motion.items[0]!.width).toBeUndefined();
    wrapper.unmount();
  });
});

// ── Texture areas ────────────────────────────────────────────────────────────

describe('texture areas (AR-A)', () => {
  it('shows frame + handles only on the selected area texture; others faded and selectable', async () => {
    const t1 = createTexture('noise', { anchor: 'space', area: { center: { x: 0.3, y: 0.3 }, size: { x: 0.2, y: 0.2 } } });
    const t2 = createTexture('sparkle', { anchor: 'space', area: { center: { x: 0.7, y: 0.7 }, size: { x: 0.2, y: 0.2 } } });
    const t3 = createTexture('strobe');
    const e = createEffect('color', 'motion', ['a']);
    e.texture.items = [t1, t2, t3];
    const editor = showEffect(e, 'texture');
    editor.select('texture', t1.id);
    const { wrapper, parentDown } = mountOverlay();
    await nextTick();
    expect(wrapper.findAll('[data-texture-area]')).toHaveLength(2);
    expect(wrapper.find(`[data-texture-area="${t1.id}"]`).findAll('[data-area-handle]')).toHaveLength(2);
    expect(wrapper.find(`[data-texture-area="${t2.id}"]`).attributes('opacity')).toBe('0.35');
    expect(wrapper.find(`[data-texture-area="${t2.id}"]`).findAll('[data-area-handle]')).toHaveLength(0);
    mouse(wrapper.find(`[data-texture-area="${t2.id}"] [data-area-body]`).element, 'mousedown', 700, 700);
    await nextTick();
    expect(editor.selection).toEqual({ layer: 'texture', id: t2.id });
    // Corner drag sizes, one undo step.
    mouse(wrapper.find(`[data-texture-area="${t2.id}"] [data-area-handle="corner"]`).element, 'mousedown', 800, 800);
    mouse(window, 'mousemove', 900, 750);
    mouse(window, 'mouseup', 900, 750);
    expect(effect.value!.texture.items[1]!.area!.size.x).toBeCloseTo(0.4);
    expect(effect.value!.texture.items[1]!.area!.size.y).toBeCloseTo(0.1);
    expect(calls.commit).toEqual(['Resize Texture Area']);
    expect(parentDown).not.toHaveBeenCalled();
    wrapper.unmount();
  });
});

/**
 * Motion tab with the motion features (packet 0x17 v7): Pulse hides easing
 * and Pass, Pass shows the Edge fader instead of the envelope editor for
 * Fill / Clear, rotate shows Arms / Twist, expand shows Origin / Count /
 * Sequence, the easing curve sits under More with its presets.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { computed, shallowRef } from 'vue';
import { useEffectEditorStore } from '~/stores/effect-editor-store';
import { cloneEffect, createEffect, createMotionSegment } from '~/utils/effects/defaults';
import type { Effect, MotionSegment } from '~/utils/effects/types';
import MotionTab from './MotionTab.vue';
import PanelSelectRow from './PanelSelectRow.vue';

// ── Fake active effect (the panel's only data/edit seam) ─────────────────────

const fake = vi.hoisted(() => ({ state: null as unknown as { effect: { value: Effect | null } } }));

// Sidebar pattern groups come from the engine store (a worker); none here.
vi.mock('~/components/engine/canvas-tools/use-pattern-groups', () => ({ usePatternGroups: () => computed(() => []) }));

vi.mock('~/composables/effects/use-active-effect', () => ({
  useActiveEffect: () => {
    const s = fake.state;
    let drag: Effect | null = null;
    return {
      effect: computed(() => s.effect.value),
      stepsEffect: computed(() => s.effect.value),
      focused: computed(() => s.effect.value),
      groups: computed(() => ({ motion: s.effect.value ? [s.effect.value] : [], texture: s.effect.value ? [s.effect.value] : [] })),
      category: computed(() => 'color'),
      fixtures: computed(() => []),
      stepsChaser: computed(() => null),
      ensureEffect: () => s.effect.value!,
      update: (m: (e: Effect) => Effect) => { s.effect.value = m(cloneEffect(s.effect.value!)); },
      preview: (m: (e: Effect) => Effect) => { drag = m(cloneEffect(s.effect.value!)); },
      commitPreview: () => { if (drag) s.effect.value = drag; drag = null; },
      cancelPreview: () => { drag = null; },
    };
  },
}));

/** Shows `effect` in the panel with `layer`/`id` selected. */
function show(effect: Effect, layer: 'motion' | 'texture', id?: string) {
  fake.state = { effect: shallowRef<Effect | null>(effect) };
  const store = useEffectEditorStore();
  store.openEffect(effect.id, { steps: ['0'], motion: effect.motion.items.map(s => s.id), texture: effect.texture.items.map(t => t.id) });
  if (id) store.select(layer, id);
  else store.selectTab(layer);
  return store;
}

/** The labelled select row `label`. */
function row(w: ReturnType<typeof mount>, label: string) {
  return w.findAllComponents(PanelSelectRow).find(c => c.props('label') === label);
}

beforeEach(() => setActivePinia(createPinia()));
afterEach(() => vi.restoreAllMocks());

/** Effect with one segment `s` of `kind`. */
function withSegment(kind: MotionSegment['kind'], extra: Partial<MotionSegment> = {}) {
  const e = createEffect('color', 'motion', [1, 2], 'e1');
  e.motion.items = [createMotionSegment(kind, { id: 's', ...extra })];
  return e;
}

/** The selected segment as stored. */
const stored = () => fake.state.effect.value!.motion.items[0]!;

describe('MotionTab · motion features', () => {
  it('Pulse: envelope with repeat, no Pass, no More (easing)', () => {
    show(withSegment('pulse'), 'motion', 's');
    const w = mount(MotionTab);
    expect(row(w, 'Pass')).toBeUndefined();
    expect(w.find('[data-testid="envelope-repeat"]').exists()).toBe(true);
    expect(w.find('[data-more]').exists()).toBe(false);
  });

  it('Pass: Fill replaces the envelope editor by the Edge fader (one undo step per choice)', async () => {
    show(withSegment('travel'), 'motion', 's');
    const w = mount(MotionTab);
    expect(row(w, 'Pass')!.props('modelValue')).toBe('through');
    row(w, 'Pass')!.vm.$emit('update', 'fill');
    await w.vm.$nextTick();
    expect(stored().pass).toBe('fill');
    expect(w.find('[data-testid="envelope-svg"]').exists()).toBe(false);
    expect(w.find('[data-edge]').exists()).toBe(true);
  });

  it('Rotate shows Arms and Twist with Through only', async () => {
    show(withSegment('rotate'), 'motion', 's');
    const w = mount(MotionTab);
    expect(w.find('[data-arms]').exists()).toBe(true);
    expect(w.find('[data-twist]').exists()).toBe(true);
    row(w, 'Pass')!.vm.$emit('update', 'clear');
    await w.vm.$nextTick();
    expect(w.find('[data-arms]').exists()).toBe(false);
  });

  it('Expand: Origin Random draws a seed and shows Count; Sequence only with several handle origins', async () => {
    show(withSegment('expand', { origins: [{ x: 0.9, y: 0.9 }] }), 'motion', 's');
    const w = mount(MotionTab);
    expect(row(w, 'Origin')!.props('modelValue')).toBe('handles');
    expect(row(w, 'Sequence')).toBeDefined();
    row(w, 'Origin')!.vm.$emit('update', 'random');
    await w.vm.$nextTick();
    expect(stored().originMode).toBe('random');
    expect(typeof stored().originSeed).toBe('number');
    expect(w.find('[data-origin-count]').exists()).toBe(true);
    expect(row(w, 'Sequence')).toBeUndefined();
  });

  it('Easing presets under More: Ping-pong stores a curve, Linear drops it', async () => {
    show(withSegment('travel'), 'motion', 's');
    const w = mount(MotionTab);
    await w.find('[data-more]').trigger('click');
    row(w, 'Easing')!.vm.$emit('update', 'ping-pong');
    await w.vm.$nextTick();
    expect(stored().curve).toHaveLength(3);
    expect(row(w, 'Easing')!.props('modelValue')).toBe('ping-pong');
    row(w, 'Easing')!.vm.$emit('update', 'linear');
    await w.vm.$nextTick();
    expect(stored().curve).toBeUndefined();
    expect(stored().easing).toBe('linear');
  });
});

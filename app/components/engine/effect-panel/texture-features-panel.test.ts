/**
 * Texture tab with the texture features (texture package 2026-12): preset
 * dropdown for every kind, Unit (Cells creates a grid, shows Cell shape),
 * Sparkle Mode, Wave Shape / Offset with Flash and Amount, noise Drift, and
 * one undo step per choice / per fader drag.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { computed, shallowRef } from 'vue';
import { useEffectEditorStore } from '~/stores/effect-editor-store';
import { cloneEffect, createEffect, createTexture } from '~/utils/effects/defaults';
import type { Effect, Texture } from '~/utils/effects/types';
import Replaceable from '~/components/extension-host/Replaceable.vue';
import TextureTab from './TextureTab.vue';
import PanelSelectRow from './PanelSelectRow.vue';
import TexturePresetSelect from './TexturePresetSelect.vue';

// ── Fake active effect (the panel's only data/edit seam) ─────────────────────

/** Effect state plus the undo labels committed (one per undo step). */
const fake = vi.hoisted(() => ({ state: null as unknown as { effect: { value: Effect | null } }, steps: [] as string[] }));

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
      groups: computed(() => ({ motion: [], texture: s.effect.value ? [s.effect.value] : [] })),
      category: computed(() => 'color'),
      fixtures: computed(() => []),
      stepsChaser: computed(() => null),
      ensureEffect: () => s.effect.value!,
      update: (m: (e: Effect) => Effect, label: string) => { s.effect.value = m(cloneEffect(s.effect.value!)); fake.steps.push(label); },
      preview: (m: (e: Effect) => Effect) => { drag = m(cloneEffect(s.effect.value!)); },
      commitPreview: (label: string) => { if (drag) { s.effect.value = drag; fake.steps.push(label); } drag = null; },
      cancelPreview: () => { drag = null; },
    };
  },
}));

/** Shows an effect with the one texture `t` (id 't') selected. */
function show(t: Texture) {
  const e = createEffect('color', 'motion', [1, 2], 'e1');
  e.texture.items = [t];
  fake.state = { effect: shallowRef<Effect | null>(e) };
  fake.steps = [];
  const store = useEffectEditorStore();
  store.openEffect(e.id, { steps: ['0'], motion: [], texture: [t.id] });
  store.select('texture', t.id);
  return mount(TextureTab);
}

/** The labelled select row `label`. */
function row(w: ReturnType<typeof mount>, label: string) {
  return w.findAllComponents(PanelSelectRow).find(c => c.props('label') === label);
}

/** The selected texture as stored. */
const stored = () => fake.state.effect.value!.texture.items[0]!;

beforeEach(() => setActivePinia(createPinia()));
afterEach(() => vi.restoreAllMocks());

describe('TextureTab · texture features', () => {
  it('every kind starts with a preset dropdown; choosing one is one undo step', async () => {
    const w = show(createTexture('strobe', { id: 't' }));
    const select = w.findComponent(TexturePresetSelect);
    expect(select.props('presetId')).toBe('strobe');
    select.vm.$emit('select', 'tremolo');
    await w.vm.$nextTick();
    expect(stored().shape).toBe('soft');
    expect(fake.steps).toEqual(['Change Wave Preset']);
    expect(w.findComponent(TexturePresetSelect).props('presetId')).toBe('tremolo');
  });

  it('Unit Cells: one update with unit cells and a grid, then Cell shape shows', async () => {
    const w = show(createTexture('noise', { id: 't' }));
    expect(row(w, 'Unit')!.props('modelValue')).toBe('pixel');
    expect(row(w, 'Cell shape')).toBeUndefined();
    row(w, 'Unit')!.vm.$emit('update', 'cells');
    await w.vm.$nextTick();
    expect(fake.steps).toEqual(['Change Unit']);
    expect(stored().unit).toBe('cells');
    expect(stored().cells).toMatchObject({ shape: 'squares' });
    row(w, 'Cell shape')!.vm.$emit('update', 'hex');
    expect(stored().cells!.shape).toBe('hex');
    expect(fake.steps).toEqual(['Change Unit', 'Change Cell Shape']);
  });

  it('Sparkle Mode Dropout is one undo step', () => {
    const w = show(createTexture('sparkle', { id: 't' }));
    expect(row(w, 'Mode')!.props('modelValue')).toBe('flash');
    row(w, 'Mode')!.vm.$emit('update', 'dropout');
    expect(stored().mode).toBe('dropout');
    expect(fake.steps).toEqual(['Change Sparkle Mode']);
  });

  it('Wave: Offset Random shows Amount (starts above 0), Shape Soft hides Flash', async () => {
    const w = show(createTexture('strobe', { id: 't' }));
    expect(w.find('[data-wave-flash]').exists()).toBe(true);
    expect(w.find('[data-wave-amount]').exists()).toBe(false);
    row(w, 'Offset')!.vm.$emit('update', 'random');
    await w.vm.$nextTick();
    expect(stored().offset).toBe('random');
    expect(stored().params.scatter).toBeGreaterThan(0);
    expect(w.find('[data-wave-amount]').exists()).toBe(true);
    row(w, 'Shape')!.vm.$emit('update', 'soft');
    await w.vm.$nextTick();
    expect(w.find('[data-wave-flash]').exists()).toBe(false);
    expect(fake.steps).toEqual(['Change Wave Offset', 'Change Wave Shape']);
  });

  it('an old wave with scatter shows Hard, Flash, Offset Random and its Amount; nothing under More', () => {
    const w = show(createTexture('strobe', { id: 't', params: { flash: 0.3, scatter: 0.4 } }));
    expect(row(w, 'Shape')!.props('modelValue')).toBe('hard');
    expect(row(w, 'Offset')!.props('modelValue')).toBe('random');
    expect(w.find('[data-wave-amount]').exists()).toBe(true);
    expect(w.find('[data-more-content]').exists()).toBe(false);
  });

  it('Rate is labelled Change Wave Rate', () => {
    const w = show(createTexture('strobe', { id: 't' }));
    row(w, 'Rate')!.vm.$emit('update', '0.5');
    expect(fake.steps).toEqual(['Change Wave Rate']);
  });

  it('a fader drag is exactly one undo step', () => {
    const w = show(createTexture('strobe', { id: 't', params: { flash: 0.3, scatter: 0.4 } }));
    const amount = w.findAllComponents(Replaceable).find(c => 'data-wave-amount' in c.vm.$attrs)!;
    amount.vm.$emit('scrub-start');
    amount.vm.$emit('update:model-value', 0.5);
    amount.vm.$emit('update:model-value', 0.7);
    amount.vm.$emit('scrub-end');
    expect(stored().params.scatter).toBe(0.7);
    expect(fake.steps).toEqual(['Change Wave']);
  });

  it('noise Drift shows under More only with patches (coherence > 0)', async () => {
    const plain = show(createTexture('noise', { id: 't' }));
    await plain.find('[data-more]').trigger('click');
    expect(plain.text()).not.toContain('Drift');
    const patches = createTexture('noise', { id: 't' });
    patches.params.coherence = 0.8;
    const w = show(patches);
    expect(w.find('[data-more-content]').exists()).toBe(true);
    expect(w.find('[data-more-content]').text()).toContain('Drift');
  });
});

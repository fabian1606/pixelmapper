/**
 * Phase 5 panel (plan §4.6): Motion PT-A (Pattern kind, ORDER group with
 * Reassign/Done and the fold (Random reshuffles, Lit at once), Order source under More, no
 * Front control), Texture X-A / A-A (Sparkle and Wave groups, wave rate
 * in Hz in time mode, anchor options, "In an area" creates the area, More
 * opens by itself, empty-state text, a first texture adopts the longest
 * layer length) and the gradient stop bar (S-B).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { computed, shallowRef } from 'vue';
import { useEffectEditorStore } from '~/stores/effect-editor-store';
import { cloneEffect, createEffect, createMotionSegment, createTexture } from '~/utils/effects/defaults';
import type { Effect, StepGradient } from '~/utils/effects/types';
import MotionTab from './MotionTab.vue';
import TextureTab from './TextureTab.vue';
import GradientStopBar from './GradientStopBar.vue';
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

// ── Motion PT-A ──────────────────────────────────────────────────────────────

describe('MotionTab · Pattern (PT-A)', () => {
  function patternEffect() {
    const e = createEffect('color', 'motion', [1, 2], 'e1');
    e.motion.items = [createMotionSegment('pattern', { id: 'p' })];
    return e;
  }

  it('shows SEGMENT → ORDER → ENVELOPE with Step by Fixtures, Reassign + Every 2nd, no Front control', () => {
    show(patternEffect(), 'motion', 'p');
    const w = mount(MotionTab);
    const groups = w.findAll('[data-group]').map(g => g.attributes('data-group'));
    expect(groups.slice(groups.indexOf('Segment'))).toEqual(['Segment', 'Order', 'Envelope']);
    expect(w.find('[data-reassign]').text()).toContain('Reassign');
    expect(row(w, 'Step by')!.props('modelValue')).toBe('fixture');
    expect(row(w, 'Fold')!.props('modelValue')).toBe('2');
    expect(w.text()).not.toContain('Front');
  });

  it('Step by sets unit and repeat; Space swaps Reassign for the shape and hides the Order source', async () => {
    show(patternEffect(), 'motion', 'p');
    const w = mount(MotionTab);
    row(w, 'Step by')!.vm.$emit('update', 'head-each');
    expect(fake.state.effect.value!.motion.items[0]!.pattern).toMatchObject({ unit: 'head', repeat: 'container' });
    row(w, 'Step by')!.vm.$emit('update', 'space');
    await w.vm.$nextTick();
    expect(fake.state.effect.value!.motion.items[0]!.pattern!.unit).toBe('space');
    expect(w.find('[data-reassign]').exists()).toBe(false);
    row(w, 'Shape')!.vm.$emit('update', 'rings');
    expect(fake.state.effect.value!.motion.items[0]!.pattern!.shape).toBe('rings');
    await w.find('[data-more]').trigger('click');
    expect(row(w, 'Order')).toBeFalsy();
  });

  it('Reassign starts the session, Done commits the ranks as the drawn order', async () => {
    const store = show(patternEffect(), 'motion', 'p');
    const w = mount(MotionTab);
    await w.find('[data-reassign]').trigger('click');
    expect(store.reassign?.segmentId).toBe('p');
    expect(w.find('[data-reassign]').text()).toContain('Done');
    store.assignRank(2, false);
    store.assignRank(1, false);
    await w.find('[data-reassign]').trigger('click');
    expect(store.reassign).toBeNull();
    const pattern = fake.state.effect.value!.motion.items[0]!.pattern!;
    expect(pattern.ranks).toEqual({ 2: 0, 1: 1 });
    expect(pattern.order).toBe('drawn');
  });

  it('Fold (Random again reshuffles, Lit at once) and the Order source edit the pattern', async () => {
    show(patternEffect(), 'motion', 'p');
    const w = mount(MotionTab);
    const pattern = () => fake.state.effect.value!.motion.items[0]!.pattern!;
    row(w, 'Fold')!.vm.$emit('update', '3');
    expect(pattern().fold).toBe(3);
    row(w, 'Fold')!.vm.$emit('update', 'pairs');
    expect(pattern().fold).toBe('pairs');
    expect(w.find('[data-lit-at-once]').exists()).toBe(false);
    row(w, 'Fold')!.vm.$emit('update', 'random');
    await w.vm.$nextTick();
    const seed = pattern().seed;
    expect(pattern().fold).toBe('random');
    expect(w.find('[data-lit-at-once]').exists()).toBe(true);
    expect(w.find('[data-reassign]').attributes('disabled')).toBeDefined();
    vi.spyOn(Math, 'random').mockReturnValue(0.123);
    row(w, 'Fold')!.vm.$emit('update', 'random');
    expect(pattern().seed).not.toBe(seed);
    await w.find('[data-more]').trigger('click');
    expect(row(w, 'Order')!.props('options').map((o: { value: string }) => o.value)).toEqual(['drawn', 'patch']);
    row(w, 'Order')!.vm.$emit('update', 'patch');
    expect(pattern().order).toBe('patch');
  });

  it('a travel segment shows no ORDER group and no Order source', async () => {
    const e = createEffect('color', 'motion', [1], 'e1');
    e.motion.items = [createMotionSegment('travel', { id: 'a' })];
    show(e, 'motion', 'a');
    const w = mount(MotionTab);
    await w.find('[data-more]').trigger('click');
    expect(w.find('[data-group="Order"]').exists()).toBe(false);
    expect(row(w, 'Order')).toBeUndefined();
    expect(row(w, 'Easing')).toBeDefined();
  });
});

// ── Texture X-A / A-A ────────────────────────────────────────────────────────

describe('TextureTab · Sparkle, Wave, Anchor', () => {
  it('empty state names all three textures; "Add Noise" adopts the motion length', async () => {
    const e = createEffect('color', 'motion', [1], 'e1');
    e.motion.items = [createMotionSegment('travel', { id: 'a' })];
    e.motion.timing.speed.beatValue = 32;
    show(e, 'texture');
    const w = mount(TextureTab);
    expect(w.text()).toContain('Add Noise, Sparkle or Wave to make the value come alive.');
    await w.find('[data-empty-layer] button').trigger('click');
    const after = fake.state.effect.value!;
    expect(after.texture.items.map(t => t.kind)).toEqual(['noise']);
    expect(after.texture.timing.speed.beatValue).toBe(32);
  });

  it('Sparkle: SPARKLE (Preset, Mode, Density, Decay, Unit) → STRENGTH → More (Anchor)', () => {
    const e = createEffect('color', 'motion', [1], 'e1');
    e.texture.items = [createTexture('sparkle', { id: 's' })];
    show(e, 'texture', 's');
    const w = mount(TextureTab);
    const groups = w.findAll('[data-group]').map(g => g.attributes('data-group'));
    expect(groups.slice(groups.indexOf('Sparkle'))).toEqual(['Sparkle', 'Strength']);
    const sparkle = w.find('[data-group="Sparkle"]').text();
    expect(sparkle).toContain('Density');
    expect(sparkle).toContain('Decay');
    expect(w.find('[aria-label="Noise preset"]').exists()).toBe(false);
    expect(w.find('[aria-label="Sparkle preset"]').exists()).toBe(true);
    expect(w.find('[data-more-content]').exists()).toBe(false);
  });

  it('Wave: rate in beats, Hz in time mode; picking a rate stores it', () => {
    const e = createEffect('color', 'motion', [1], 'e1');
    e.texture.items = [createTexture('strobe', { id: 's' })];
    show(e, 'texture', 's');
    const w = mount(TextureTab);
    expect(row(w, 'Rate')!.props('unit')).toBe('beat');
    expect(row(w, 'Rate')!.props('modelValue')).toBe('0.25');
    row(w, 'Rate')!.vm.$emit('update', '0.125');
    expect(fake.state.effect.value!.texture.items[0]!.params.rate).toBe(0.125);

    const t = createEffect('color', 'motion', [1], 'e2');
    t.texture.timing.speed.mode = 'time';
    t.texture.items = [createTexture('strobe', { id: 's' })];
    show(t, 'texture', 's');
    const w2 = mount(TextureTab);
    expect(row(w2, 'Rate')!.props('unit')).toBe('Hz');
    expect(row(w2, 'Rate')!.props('modelValue')).toBe('10');
  });

  it('Anchor: "On the front" only with motion; "In an area" creates the area and More stays open', async () => {
    const e = createEffect('color', 'motion', [1], 'e1');
    e.texture.items = [createTexture('noise', { id: 'n' })];
    show(e, 'texture', 'n');
    const w = mount(TextureTab);
    expect(w.find('[data-more-content]').exists()).toBe(false);
    await w.find('[data-more]').trigger('click');
    expect(row(w, 'Anchor')!.props('options').map((o: { value: string }) => o.value)).toEqual(['progress', 'space']);
    row(w, 'Anchor')!.vm.$emit('update', 'space');
    expect(fake.state.effect.value!.texture.items[0]!.area).toBeDefined();

    // A texture whose anchor differs from the default opens More by itself.
    const m = createEffect('color', 'motion', [1], 'e2');
    m.motion.items = [createMotionSegment('travel', { id: 'a' })];
    m.texture.items = [createTexture('noise', { id: 'n', anchor: 'front' })];
    show(m, 'texture', 'n');
    const w2 = mount(TextureTab);
    expect(w2.find('[data-more-content]').exists()).toBe(true);
    expect(row(w2, 'Anchor')!.props('options').map((o: { value: string }) => o.value)).toEqual(['progress', 'front', 'space']);
  });
});

// ── Gradient stop bar (S-B) ──────────────────────────────────────────────────

describe('GradientStopBar', () => {
  const gradient: StepGradient = {
    stepIndex: 0,
    from: { x: 0, y: 0 },
    to: { x: 1, y: 0 },
    stops: [{ pos: 0, values: { RED: 255 } }, { pos: 1, values: { BLUE: 255 } }],
    fixtureIds: [1],
  };

  beforeEach(() => {
    // Bar: 212 px wide at x = 0 → positions map to x = 6 + p * 200.
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
      left: 0, top: 0, width: 212, height: 32, right: 212, bottom: 32, x: 0, y: 0, toJSON: () => ({}),
    } as DOMRect);
  });

  it('a click on the bar adds a stop there', async () => {
    const w = mount(GradientStopBar, { props: { gradient, selected: 0 } });
    await w.find('[data-gradient-strip]').trigger('click', { clientX: 106 });
    expect(w.emitted('add')![0]).toEqual([0.5]);
  });

  it('dragging a stop selects it, previews and commits once', async () => {
    const w = mount(GradientStopBar, { props: { gradient, selected: 0 } });
    await w.find('[data-stop="1"]').trigger('pointerdown', { button: 0, pointerId: 1 });
    expect(w.emitted('select')![0]).toEqual([1]);
    await w.find('[data-gradient-bar]').trigger('pointermove', { clientX: 156, pointerId: 1 });
    expect(w.emitted('move-preview')!.at(-1)).toEqual([1, 0.75]);
    await w.find('[data-gradient-bar]').trigger('pointerup', { pointerId: 1 });
    expect(w.emitted('move-commit')).toHaveLength(1);
  });

  it('Backspace deletes the selected stop and never reaches the panel', async () => {
    const outer = vi.fn();
    const w = mount(GradientStopBar, { props: { gradient, selected: 1 }, attachTo: document.body });
    w.element.parentElement!.addEventListener('keydown', outer);
    await w.find('[data-gradient-bar]').trigger('keydown', { key: 'Backspace' });
    expect(w.emitted('delete')![0]).toEqual([1]);
    expect(outer).not.toHaveBeenCalled();
    w.unmount();
  });
});

// ── Element blend ────────────────────────────────────────────────────────────

describe('Blend row (element blend modes)', () => {
  /** Motion effect: `top` in row 0 over `bottom` in row 1, both over the whole section. */
  function stacked() {
    const e = createEffect('color', 'motion', [1], 'eb');
    e.motion.items = [
      createMotionSegment('travel', { id: 'top', row: 0 }),
      createMotionSegment('travel', { id: 'bottom', row: 1 }),
    ];
    return e;
  }

  it('shows on concurrent segments in different rows; edits its blend', () => {
    show(stacked(), 'motion', 'top');
    const w = mount(MotionTab);
    expect(row(w, 'Blend')!.props('modelValue')).toBe('add');
    row(w, 'Blend')!.vm.$emit('update', 'multiply');
    expect(fake.state.effect.value!.motion.items[0]!.blend).toBe('multiply');
    show(stacked(), 'motion', 'bottom');
    expect(row(mount(MotionTab), 'Blend')).toBeTruthy();
    // Sequential segments in one row: Blend with a hint to layer them.
    const seq = createEffect('color', 'motion', [1], 'es');
    seq.motion.items = [
      createMotionSegment('travel', { id: 'a', start: 0, end: 0.5, row: 0 }),
      createMotionSegment('travel', { id: 'b', start: 0.5, end: 1, row: 0 }),
    ];
    show(seq, 'motion', 'a');
    const seqPanel = mount(MotionTab);
    expect(row(seqPanel, 'Blend')).toBeTruthy();
    expect(seqPanel.find('[data-blend-hint]').exists()).toBe(true);
  });

  it('texture blend defaults to Multiply and offers no Add', () => {
    const e = createEffect('color', 'texture', [1], 'et');
    e.texture.items = [createTexture('noise', { id: 'a', row: 0 }), createTexture('strobe', { id: 'b', row: 1 })];
    show(e, 'texture', 'a');
    const w = mount(TextureTab);
    const blend = row(w, 'Blend')!;
    expect(blend.props('modelValue')).toBe('multiply');
    expect(blend.props('options').map((o: { value: string }) => o.value)).not.toContain('add');
    blend.vm.$emit('update', 'override');
    expect(fake.state.effect.value!.texture.items[0]!.blend).toBe('override');
  });
});

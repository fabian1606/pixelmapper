/**
 * Component tests of the effect timeline for the "Darf nie passieren" items
 * that live in the timeline (design doc) and its interaction rules:
 * - a click on a greyed element switches tab + selects in ONE click (rule 2);
 * - a click on a ghost selects the original, original + copies highlighted (rule 3);
 * - the timeline never closes on its own (Esc, empty clicks, element changes — rules 7, 22);
 * - the timeline never moves or shrinks the canvas (layout class contract);
 * - drags preview live and commit one undo step; Esc restores (rules 7, 23, 30);
 * - Delete deletes the selection and never reaches the page shortcuts (rule 29).
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { computed, defineComponent, h } from 'vue';
import { useEffectEditorStore } from '~/stores/effect-editor-store';
import type { ChannelChaserConfig, SpeedConfig } from '~/utils/engine/types';
import { createEffect, createMotionSegment } from '~/utils/effects/defaults';
import { computeTimelineLayout, groupsInput } from '~/utils/effects/timeline-layout';
import type { Effect } from '~/utils/effects/types';
import EffectTimeline from './EffectTimeline.vue';
import { LABEL_WIDTH_PX, LANE_PAD_LEFT_PX, LANE_PAD_RIGHT_PX, PANEL_GAP_PX, PANEL_RIGHT_PX, PANEL_WIDTH_PX, TIMELINE_RIGHT_PX } from './timeline-geometry';
import type { TimelineData, TimelineEditPort } from './timeline-port';

// ── Fixtures ─────────────────────────────────────────────────────────────────

/** Beat speed. */
function beats(beatValue: number): SpeedConfig {
  return { mode: 'beat', timeMs: 500, beatValue, beatOffset: 0 };
}

/** Playing chaser: `count` steps of `len` beats. */
function chaser(count: number, len: number): ChannelChaserConfig {
  return {
    stepValues: Array.from({ length: count }, (_, i) => i * 100),
    stepsCount: count,
    activeEditStep: 0,
    isPlaying: true,
    stepDuration: beats(len),
    fadeDuration: { mode: 'beat', timeMs: 0, beatValue: 0, beatOffset: 0 },
    playback: 'loop',
    cycle: 0,
  };
}

/** 8-beat motion with two segments (a: 0–0.5, b: 0.5–1). */
function motionEffect(): Effect {
  const e = createEffect('color', 'motion', [1], 'e1');
  e.motion.timing.speed = beats(8);
  e.motion.items = [
    createMotionSegment('travel', { id: 'a', start: 0, end: 0.5, row: 0 }),
    createMotionSegment('expand', { id: 'b', start: 0.5, end: 1, row: 0 }),
  ];
  return e;
}

/** Fake edit port recording every call. */
function fakePort() {
  return {
    effect: { preview: vi.fn(), commitPreview: vi.fn(), cancelPreview: vi.fn(), update: vi.fn() },
    steps: { preview: vi.fn(), commit: vi.fn(), cancel: vi.fn() },
  } satisfies TimelineEditPort;
}

/** Lane geometry for happy-dom (no layout engine): an 800 px lane, 8 beats → 100 px/beat. */
const LANE_PX = 800;
const BODY_WIDTH = LABEL_WIDTH_PX + LANE_PAD_LEFT_PX + LANE_PAD_RIGHT_PX + LANE_PX;
/** Client x of axis position `beat` on the 8-beat axis. */
function xAt(beat: number): number {
  return LABEL_WIDTH_PX + LANE_PAD_LEFT_PX + (beat / 8) * LANE_PX;
}

/**
 * Mounts the timeline with the shown effect open in the editor store; the
 * layout follows the store's active tab like in the host.
 */
function mountTimeline(effect: Effect, steps: ChannelChaserConfig | null, port = fakePort()) {
  const store = useEffectEditorStore();
  store.openEffect('e1', {
    steps: Array.from({ length: steps?.stepsCount ?? 1 }, (_, i) => String(i)),
    motion: effect.motion.items.map(s => s.id),
    texture: effect.texture.items.map(t => t.id),
  });
  // The single motion/texture pair renders as the placeholder groups of both layers.
  const data: TimelineData = { groupEffects: { 'motion:new': effect, 'texture:new': effect }, steps, stepColors: ['rgb(0, 0, 255)', 'rgb(255, 0, 128)'], bpm: 120 };
  const Wrapper = defineComponent({
    setup() {
      const layout = computed(() => computeTimelineLayout({ effect, steps, activeLayer: store.activeTab, bpm: 120 }));
      return () => h(EffectTimeline, { layout: layout.value, data, playhead: null, port });
    },
  });
  const wrapper = mount(Wrapper, { attachTo: document.body });
  return { store, port, wrapper };
}

/** Blocks of a layer + id. */
function blocks(wrapper: VueWrapper, layer: string, id: string) {
  return wrapper.findAll(`[data-testid="timeline-block"][data-layer="${layer}"][data-id="${id}"]`);
}

beforeEach(() => {
  setActivePinia(createPinia());
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    left: 0, top: 0, right: BODY_WIDTH, bottom: 200, width: BODY_WIDTH, height: 200, x: 0, y: 0, toJSON: () => ({}),
  } as DOMRect);
});

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

// ── Selection ────────────────────────────────────────────────────────────────

describe('selection from the timeline', () => {
  it('a click on a greyed step switches to Steps and selects it in ONE click (rule 2)', async () => {
    const { store, wrapper } = mountTimeline(motionEffect(), chaser(2, 2));
    store.selectTab('motion');
    await wrapper.vm.$nextTick();
    const greyed = blocks(wrapper, 'steps', '1').find(b => !b.attributes('data-ghost'))!;
    await greyed.trigger('pointerdown', { button: 0 });
    expect(store.activeTab).toBe('steps');
    expect(store.selection).toEqual({ layer: 'steps', id: '1' });
  });

  it('a click on a ghost selects the original and highlights original + copies (rule 3)', async () => {
    // 4-beat steps under an 8-beat motion: one original, one ghost copy.
    const { store, wrapper } = mountTimeline(motionEffect(), chaser(2, 2));
    store.selectTab('motion');
    await wrapper.vm.$nextTick();
    const ghost = blocks(wrapper, 'steps', '0').find(b => b.attributes('data-ghost'))!;
    expect(ghost).toBeTruthy();
    await ghost.trigger('pointerdown', { button: 0 });
    expect(store.activeTab).toBe('steps');
    expect(store.selection).toEqual({ layer: 'steps', id: '0' });
    const all = blocks(wrapper, 'steps', '0');
    expect(all.length).toBe(2);
    expect(all.every(b => b.attributes('data-highlighted') !== undefined)).toBe(true);
    expect(all.filter(b => b.attributes('data-selected') !== undefined).length).toBe(1);
  });

  it('an empty click clears the selection and keeps the tab (rule 6)', async () => {
    const { store, wrapper } = mountTimeline(motionEffect(), chaser(2, 2));
    store.select('motion', 'a');
    await wrapper.vm.$nextTick();
    await wrapper.find('[data-testid="timeline-ruler"]').trigger('pointerdown', { button: 0 });
    expect(store.selection).toBeNull();
    expect(store.activeTab).toBe('motion');
  });

  it('a double-click in a greyed group switches the tab and creates nothing (rule 28)', async () => {
    const { store, port, wrapper } = mountTimeline(motionEffect(), chaser(2, 2));
    store.selectTab('motion');
    await wrapper.vm.$nextTick();
    const lane = wrapper.find('[data-testid="timeline-group"][data-layer="steps"] [data-testid="timeline-lane"]');
    await lane.trigger('dblclick', { clientX: xAt(1) });
    expect(store.activeTab).toBe('steps');
    expect(port.steps.commit).not.toHaveBeenCalled();
    expect(port.effect.update).not.toHaveBeenCalled();
  });

  it('a double-click on an empty spot of the active group creates there and selects it (rule 28)', async () => {
    const effect = createEffect('color', 'motion', [1], 'e1');
    effect.texture.items = [];
    const { store, port, wrapper } = mountTimeline(effect, chaser(2, 2));
    store.selectTab('texture');
    await wrapper.vm.$nextTick();
    const lane = wrapper.find('[data-testid="timeline-group"][data-layer="texture"] [data-testid="timeline-lane"]');
    await lane.trigger('dblclick', { clientX: xAt(4), clientY: 30 });
    expect(port.effect.update).toHaveBeenCalledTimes(1);
    const [mutator, description] = port.effect.update.mock.calls[0]!;
    expect(description).toBe('Add Texture');
    const next = (mutator as (e: Effect) => Effect)(effect);
    expect(next.texture.items).toHaveLength(1);
    // The axis is the 4-beat steps cycle; the empty texture section is 8 beats:
    // the middle of the lane (beat 2) is texture progress 0.25.
    expect(next.texture.items[0]!.start).toBeCloseTo(0.25, 6);
    expect(store.selection).toEqual({ layer: 'texture', id: next.texture.items[0]!.id });
  });
});

// ── Never closes on its own ──────────────────────────────────────────────────

describe('the timeline never closes on its own (rules 7, 22)', () => {
  it('Esc clears the selection but keeps the timeline open', async () => {
    const { store, wrapper } = mountTimeline(motionEffect(), chaser(2, 2));
    store.openTimeline();
    store.select('motion', 'a');
    await wrapper.find('[data-testid="effect-timeline"]').trigger('keydown', { key: 'Escape' });
    expect(store.selection).toBeNull();
    expect(store.timelineOpen).toBe(true);
    await wrapper.find('[data-testid="effect-timeline"]').trigger('keydown', { key: 'Escape' });
    expect(store.timelineOpen).toBe(true);
  });

  it('elements vanishing, tab switches and empty clicks never close it', async () => {
    const { store, wrapper } = mountTimeline(motionEffect(), chaser(2, 2));
    store.openTimeline();
    store.elementsChanged({ steps: ['0'], motion: [], texture: [] });
    store.selectTab('texture');
    await wrapper.find('[data-testid="timeline-ruler"]').trigger('pointerdown', { button: 0 });
    expect(store.timelineOpen).toBe(true);
  });

  it('only × closes it, marking the effect manually closed (rule 20)', async () => {
    const { store, wrapper } = mountTimeline(motionEffect(), chaser(2, 2));
    store.openTimeline();
    await wrapper.find('[data-testid="timeline-close"]').trigger('click');
    expect(store.timelineOpen).toBe(false);
    // A third element must not reopen it (D8).
    store.elementsChanged({ steps: ['0', '1', '2'], motion: ['a', 'b', 'c'], texture: [] });
    expect(store.timelineOpen).toBe(false);
  });
});

// ── Drags ────────────────────────────────────────────────────────────────────

describe('drags (rules 7, 23, 30)', () => {
  it('moving a segment previews live and commits exactly one undo step on release', async () => {
    const effect = motionEffect();
    const { store, port, wrapper } = mountTimeline(effect, null);
    store.selectTab('motion');
    await wrapper.vm.$nextTick();
    const block = blocks(wrapper, 'motion', 'a')[0]!;
    await block.trigger('pointerdown', { button: 0, clientX: xAt(1), clientY: 20 });
    window.dispatchEvent(new PointerEvent('pointermove', { clientX: xAt(2), clientY: 20, altKey: true }));
    window.dispatchEvent(new PointerEvent('pointermove', { clientX: xAt(2.5), clientY: 20, altKey: true }));
    expect(port.effect.preview).toHaveBeenCalledTimes(2);
    const edit = port.effect.preview.mock.calls[1]![0] as (e: Effect) => Effect;
    // Travel 0–4 beats moved by +1.5 beats; expand keeps its place.
    expect(edit(effect).motion.items.find(s => s.id === 'a')!.start).toBeCloseTo(1.5 / 8, 6);
    window.dispatchEvent(new PointerEvent('pointerup', { clientX: xAt(2.5) }));
    expect(port.effect.commitPreview).toHaveBeenCalledTimes(1);
    expect(port.effect.commitPreview).toHaveBeenCalledWith('Move Segment');
    expect(store.selection).toEqual({ layer: 'motion', id: 'a' });
  });

  it('a click without movement selects and commits nothing', async () => {
    const { store, port, wrapper } = mountTimeline(motionEffect(), null);
    store.selectTab('motion');
    await wrapper.vm.$nextTick();
    await blocks(wrapper, 'motion', 'b')[0]!.trigger('pointerdown', { button: 0, clientX: xAt(5), clientY: 20 });
    window.dispatchEvent(new PointerEvent('pointerup', { clientX: xAt(5) }));
    expect(store.selection).toEqual({ layer: 'motion', id: 'b' });
    expect(port.effect.preview).not.toHaveBeenCalled();
    expect(port.effect.commitPreview).not.toHaveBeenCalled();
  });

  it('Esc during a drag restores the drag start and records no undo step', async () => {
    const { store, port, wrapper } = mountTimeline(motionEffect(), null);
    store.selectTab('motion');
    store.openTimeline();
    await wrapper.vm.$nextTick();
    await blocks(wrapper, 'motion', 'a')[0]!.trigger('pointerdown', { button: 0, clientX: xAt(1), clientY: 20 });
    window.dispatchEvent(new PointerEvent('pointermove', { clientX: xAt(3), clientY: 20 }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    window.dispatchEvent(new PointerEvent('pointerup', { clientX: xAt(3) }));
    expect(port.effect.cancelPreview).toHaveBeenCalledTimes(1);
    expect(port.effect.commitPreview).not.toHaveBeenCalled();
    // The drag's Esc neither clears the selection nor closes the timeline.
    expect(store.selection).toEqual({ layer: 'motion', id: 'a' });
    expect(store.timelineOpen).toBe(true);
  });

  it('dragging a step boundary goes through the steps port (one commit)', async () => {
    const steps = chaser(2, 2);
    const { store, port, wrapper } = mountTimeline(createEffect('color', 'motion', [1], 'e1'), steps);
    store.selectTab('steps');
    await wrapper.vm.$nextTick();
    const handle = blocks(wrapper, 'steps', '1')[0]!.find('[data-testid="timeline-handle-start"]');
    // The steps axis is 4 beats here: 200 px per beat.
    await handle.trigger('pointerdown', { button: 0, clientX: LABEL_WIDTH_PX + LANE_PAD_LEFT_PX + 400, clientY: 20 });
    window.dispatchEvent(new PointerEvent('pointermove', { clientX: LABEL_WIDTH_PX + LANE_PAD_LEFT_PX + 600, altKey: true }));
    window.dispatchEvent(new PointerEvent('pointerup', {}));
    expect(port.steps.commit).toHaveBeenCalledTimes(1);
    const [description, patch] = port.steps.commit.mock.calls[0]!;
    expect(description).toBe('Move Step Boundary');
    expect((patch as (c: ChannelChaserConfig) => { stepLengths?: number[] })(steps).stepLengths).toEqual([3, 1]);
  });
});

// ── Delete ───────────────────────────────────────────────────────────────────

describe('Delete / Backspace (rule 29)', () => {
  it('deletes the selected segment as one undo step and stops the page shortcut', async () => {
    const effect = motionEffect();
    const { store, port, wrapper } = mountTimeline(effect, null);
    store.select('motion', 'a');
    const pageShortcut = vi.fn();
    window.addEventListener('keydown', pageShortcut);
    await wrapper.find('[data-testid="effect-timeline"]').trigger('keydown', { key: 'Delete' });
    window.removeEventListener('keydown', pageShortcut);
    expect(pageShortcut).not.toHaveBeenCalled();
    expect(port.effect.update).toHaveBeenCalledTimes(1);
    const [mutator, description] = port.effect.update.mock.calls[0]!;
    expect(description).toBe('Delete Segment');
    expect((mutator as (e: Effect) => Effect)(effect).motion.items.map(s => s.id)).toEqual(['b']);
  });

  it('the last step cannot be deleted', async () => {
    const single = chaser(1, 2);
    const { store, port, wrapper } = mountTimeline(createEffect('color', 'motion', [1], 'e1'), single);
    store.select('steps', '0');
    await wrapper.find('[data-testid="effect-timeline"]').trigger('keydown', { key: 'Backspace' });
    const patch = port.steps.commit.mock.calls[0]?.[1] as ((c: ChannelChaserConfig) => unknown) | undefined;
    expect(patch?.(single) ?? null).toBeNull();
  });
});

// ── Placement contract ───────────────────────────────────────────────────────

describe('placement: the timeline never moves or shrinks the canvas', () => {
  // Vitest runs from the repository root.
  const read = (p: string) => readFileSync(`${process.cwd()}/${p}`, 'utf8');

  it('the overlay and the button are absolutely positioned at bottom-4 (out of the layout flow)', () => {
    const host = read('app/components/engine/effect-timeline/EffectTimelineHost.vue');
    const positioned = [...host.matchAll(/class="pointer-events-auto absolute bottom-4 z-20"/g)];
    expect(positioned).toHaveLength(2);
    // No flex/width classes that would take space next to the canvas.
    expect(host).not.toMatch(/class="[^"]*\b(flex-1|shrink-0|relative)\b[^"]*"\s*:style="placement"/);
  });

  it('the right inset follows the panel classes (right-14, w-72) plus a 12 px gap', () => {
    const sidebar = read('app/components/engine/FixturePropertiesSidebar.vue');
    expect(sidebar).toMatch(/absolute right-14 top-4 bottom-4 w-72/);
    expect(PANEL_RIGHT_PX).toBe(14 * 4);
    expect(PANEL_WIDTH_PX).toBe(72 * 4);
    expect(PANEL_GAP_PX).toBe(12);
    expect(TIMELINE_RIGHT_PX).toBe(56 + 288 + 12);
  });

  it('the timeline is registered as a floating overlay (clicks do not close the panel)', async () => {
    const { FLOATING_OVERLAY_SELECTORS } = await import('~/utils/floating-overlay');
    expect(FLOATING_OVERLAY_SELECTORS).toContain('[data-effect-timeline]');
  });
});

// ── Groups (several effects of one layer) ────────────────────────────────────

describe('groups of a mixed selection', () => {
  /** A motion effect with one segment `s-<id>`. */
  function motion(id: string): Effect {
    const e = createEffect('color', 'motion', [id], id);
    e.motion.timing.speed = beats(8);
    e.motion.items = [createMotionSegment('travel', { id: `s-${id}`, start: 0, end: 1, row: 0 })];
    return e;
  }

  /** Two motion groups "Front" and "Robe Pixel 8" on the Motion tab. */
  function mountGroups() {
    const a = motion('a');
    const b = motion('b');
    const store = useEffectEditorStore();
    store.openEffect('sel', { steps: ['0'], motion: ['s-a', 's-b'], texture: [] });
    store.selectTab('motion');
    const port = fakePort();
    const data: TimelineData = {
      groupEffects: { 'motion:a': a, 'motion:b': b, 'texture:new': createEffect('color', 'texture', [], 'new') },
      groupLabels: { 'motion:a': 'Front', 'motion:b': 'Robe Pixel 8' },
      steps: null,
      stepColors: [],
      bpm: 120,
    };
    const Wrapper = defineComponent({
      setup() {
        const layout = computed(() => computeTimelineLayout({ groups: groupsInput({ motion: [a, b], texture: [] }), steps: null, activeLayer: store.activeTab, bpm: 120 }));
        return () => h(EffectTimeline, { layout: layout.value, data, playhead: null, port });
      },
    });
    return { store, port, wrapper: mount(Wrapper, { attachTo: document.body }) };
  }

  it('shows one labelled group per effect, none focused until an element is selected', async () => {
    const { store, wrapper } = mountGroups();
    const groups = wrapper.findAll('[data-testid="timeline-group"][data-layer="motion"]');
    expect(groups.map(g => g.find('[data-testid="timeline-group-label"]').text())).toEqual(['Front', 'Robe Pixel 8']);
    expect(wrapper.findAll('[data-focused]')).toHaveLength(0);

    store.select('motion', 's-b');
    await wrapper.vm.$nextTick();
    const focused = wrapper.findAll('[data-focused]');
    expect(focused).toHaveLength(1);
    expect(focused[0]!.attributes('data-group-key')).toBe('motion:b');
    wrapper.unmount();
  });

  it('assign button sits in the selected group label; it toggles the mode, Esc ends it', async () => {
    const { store, wrapper } = mountGroups();
    const button = () => wrapper.find('[data-testid="timeline-assign"]');
    // No group selected: no button.
    expect(button().exists()).toBe(false);

    store.select('motion', 's-b');
    await wrapper.vm.$nextTick();
    const groups = wrapper.findAll('[data-testid="timeline-group"][data-layer="motion"]');
    expect(groups[0]!.find('[data-testid="timeline-assign"]').exists()).toBe(false);
    expect(groups[1]!.find('[data-testid="timeline-assign"]').exists()).toBe(true);

    await button().trigger('click');
    expect(store.assigning).toBe(true);
    expect(button().attributes('aria-pressed')).toBe('true');
    await button().trigger('click');
    expect(store.assigning).toBe(false);

    await button().trigger('click');
    await wrapper.find('[data-testid="effect-timeline"]').trigger('keydown', { key: 'Escape' });
    expect(store.assigning).toBe(false);
    wrapper.unmount();
  });

  it('a press on the greyed Steps label switches back to the Steps tab', async () => {
    const { store, wrapper } = mountTimeline(motionEffect(), chaser(2, 2));
    store.selectTab('motion');
    await wrapper.vm.$nextTick();
    await wrapper.find('[data-testid="timeline-group"][data-layer="steps"] [data-testid="timeline-label"]').trigger('pointerdown');
    expect(store.activeTab).toBe('steps');
    expect(wrapper.find('[data-testid="effect-timeline"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it('a press on a group label switches the tab and selects that group', async () => {
    const { store, wrapper } = mountGroups();
    const label = (layer: string, i = 0) => wrapper.findAll(`[data-testid="timeline-group"][data-layer="${layer}"] [data-testid="timeline-label"]`)[i]!;
    await label('motion', 1).trigger('pointerdown');
    expect(store.activeTab).toBe('motion');
    expect(store.selection).toEqual({ layer: 'motion', id: 's-b' });
    await wrapper.vm.$nextTick();
    // Steps has no blocks here (no chaser) → its label is hidden; switch via the store-visible tab instead.
    store.selectTab('texture');
    await wrapper.vm.$nextTick();
    await label('texture').trigger('pointerdown');
    expect(store.activeTab).toBe('texture');
    await label('motion', 0).trigger('pointerdown');
    expect(store.activeTab).toBe('motion');
    expect(store.selection).toEqual({ layer: 'motion', id: 's-a' });
    wrapper.unmount();
  });

  it('deletes in the group of the selected element', async () => {
    const { store, port, wrapper } = mountGroups();
    store.select('motion', 's-b');
    await wrapper.vm.$nextTick();
    await wrapper.find('[data-testid="effect-timeline"]').trigger('keydown', { key: 'Delete' });
    expect(port.effect.update).toHaveBeenCalledTimes(1);
    expect(port.effect.update.mock.calls[0]![2]).toBe('b');
    wrapper.unmount();
  });
});

// ── All channels ─────────────────────────────────────────────────────────────

describe('all channels', () => {
  /** Color is edited; Position (one motion segment) is a further category. */
  function mountChannels(categories: ('color' | 'position')[]) {
    const store = useEffectEditorStore();
    const color = motionEffect();
    const pos = createEffect('position', 'motion', [1], 'p');
    pos.motion.timing.speed = beats(8);
    pos.motion.items = [createMotionSegment('travel', { id: 's-p' })];
    store.openEffect('sel', { steps: ['0'], motion: color.motion.items.map(s => s.id), texture: [] });
    const data: TimelineData = {
      groupEffects: { 'motion:new': color, 'texture:new': color, 'position/motion:p': pos, 'position/texture:new': pos },
      steps: null,
      stepColors: [],
      category: 'color',
      categories,
      bpm: 120,
    };
    const Wrapper = defineComponent({
      setup() {
        const layout = computed(() => computeTimelineLayout({
          category: 'color',
          effect: color,
          steps: null,
          others: store.allChannels && categories.length > 1
            ? [{ category: 'position', steps: null, groups: groupsInput({ motion: [pos], texture: [] }) }]
            : [],
          activeLayer: store.activeTab,
          bpm: 120,
        }));
        return () => h(EffectTimeline, { layout: layout.value, data, playhead: null, port: fakePort() });
      },
    });
    return { store, wrapper: mount(Wrapper, { attachTo: document.body }) };
  }

  it('shows the toggle only with more than one channel category', () => {
    const one = mountChannels(['color']);
    expect(one.wrapper.find('[data-testid="timeline-all-channels"]').exists()).toBe(false);
    one.wrapper.unmount();
    const two = mountChannels(['color', 'position']);
    expect(two.wrapper.find('[data-testid="timeline-all-channels"]').exists()).toBe(true);
    two.wrapper.unmount();
  });

  it('shows a track rail per category; a press in another category opens it with the element', async () => {
    const { store, wrapper } = mountChannels(['color', 'position']);
    await wrapper.find('[data-testid="timeline-all-channels"]').trigger('click');
    expect(store.allChannels).toBe(true);
    // One track rail per category (icon only, named for screen readers); the edited one is current.
    const rails = wrapper.findAll('[data-testid="timeline-category"]');
    expect(rails.map(r => r.attributes('aria-label'))).toEqual(['Color', 'Position']);
    expect(rails[0]!.attributes('aria-current')).toBe('true');

    await wrapper.find('[data-testid="timeline-block"][data-id="s-p"]').trigger('pointerdown', { button: 0 });
    expect(store.categoryRequest).toEqual({ category: 'position', select: { layer: 'motion', id: 's-p' } });
    // The edited category's selection is untouched until the panel switches.
    expect(store.selection).toBeNull();
    wrapper.unmount();
  });
});

describe('height', () => {
  it('caps the height and scrolls; the top grip reports the dragged height (up = taller)', async () => {
    const store = useEffectEditorStore();
    store.openEffect('e1', { steps: ['0', '1'], motion: ['a', 'b'], texture: [] });
    const onResize = vi.fn();
    const effect = motionEffect();
    const wrapper = mount(EffectTimeline, {
      props: {
        layout: computeTimelineLayout({ effect, steps: chaser(2, 2), activeLayer: 'motion', bpm: 120 }),
        data: { groupEffects: { 'motion:new': effect, 'texture:new': effect }, steps: chaser(2, 2), stepColors: [], bpm: 120 },
        playhead: null,
        port: fakePort(),
        maxHeight: 200,
        onResize,
      },
      attachTo: document.body,
    });
    expect(wrapper.find('[data-testid="effect-timeline"]').attributes('style')).toContain('max-height: 200px');
    expect(wrapper.find('[data-testid="timeline-scroll"]').classes()).toContain('overflow-y-auto');

    await wrapper.find('[data-testid="timeline-resize"]').trigger('pointerdown', { button: 0, clientY: 500 });
    window.dispatchEvent(new PointerEvent('pointermove', { clientY: 440 }));
    window.dispatchEvent(new PointerEvent('pointerup', { clientY: 440 }));
    // The mocked rect is 200 px high: dragging 60 px up asks for 260 px.
    expect(onResize).toHaveBeenLastCalledWith(260);
    wrapper.unmount();
  });
});


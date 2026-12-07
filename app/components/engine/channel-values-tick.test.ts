/**
 * Chaser configs are plain objects (no deep `reactive()`): UI that shows
 * channel values re-reads them on `engineStore.channelValuesTick`. Each test
 * mutates a config the way the app does, calls the store API the app calls
 * (`markChannelsDirty`, `flushEngineOutput`, a history command) and asserts
 * the reader shows the new value after `nextTick()`.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { computed, defineComponent, h, nextTick } from 'vue';
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { Fixture } from '~/utils/engine/core/fixture';
import type { Channel } from '~/utils/engine/core/channel';
import type { ChannelSection } from './composables/use-channel-sections';
import { channelView } from '~/utils/extensions/scope-views';
import Replaceable from '~/components/extension-host/Replaceable.vue';

beforeAll(() => {
  // EffectEngine spawns a worker in the browser; not needed here.
  vi.stubGlobal('Worker', class { postMessage() {} terminate() {} onmessage = null; onerror = null; });
  vi.stubGlobal('useRouter', () => ({ push: () => {} }));
  vi.stubGlobal('useRoute', () => ({ params: { id: 'p1' }, path: '/project/p1' }));
  vi.stubGlobal('useSupabaseClient', () => ({}));
  vi.stubGlobal('useSupabaseUser', () => ({ value: null }));
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', () => {});
});

beforeEach(() => {
  setActivePinia(createPinia());
});

enableAutoUnmount(afterEach);

// ── Helpers ─────────────────────────────────────

/** The engine store of the active Pinia (real store, worker stubbed). */
async function engineStore() {
  const { useEngineStore } = await import('~/stores/engine-store');
  return useEngineStore();
}

/** A plain chaser config with one step. */
function chaser(value: number): Channel['chaserConfig'] {
  return {
    stepValues: [value], stepsCount: 1, activeEditStep: 0, isPlaying: false,
    stepDuration: { mode: 'beat', timeMs: 1000, beatValue: 1, beatOffset: 0 },
    fadeDuration: { mode: 'beat', timeMs: 0, beatValue: 0, beatOffset: 0 },
  };
}

/** A moving head with PAN and TILT (plain configs, as built by the app). */
function movingHead(id: string): Fixture {
  const ch = (type: Channel['type'], addressOffset: number): Channel => ({
    type, addressOffset, role: 'NONE', colorValue: '#ffffff', defaultValue: 0, chaserConfig: chaser(0),
  });
  return new Fixture(id, [ch('PAN', 0), ch('TILT', 1)]);
}

/** One section with an entry per channel type (as `useChannelSections` builds them). */
function sectionOf(fixtures: Fixture[], types: Channel['type'][]): ChannelSection[] {
  return [{ name: 'Combined', showLabel: false, entries: types.map(t => ({ channelType: t, oflChannelName: t, fixtures })) }];
}

/** `modelValue` of the replaceable input `name` inside the wrapper. */
function modelOf(w: VueWrapper, name: string): unknown {
  const r = w.findAllComponents(Replaceable).find(c => c.props('name') === name);
  if (!r) throw new Error(`no ${name}`);
  // Replaceable forwards everything but `name` as attrs to the implementation.
  const attrs = (r.vm as unknown as { $attrs: Record<string, unknown> }).$attrs;
  return attrs['modelValue'] ?? attrs['model-value'];
}

/** Writes step 0 of a channel in place (like the controls' `writeStep`). */
function writeStep0(ch: Channel, value: number): void {
  ch.chaserConfig.stepValues[0] = value;
}

// ── Property controls ───────────────────────────

describe('channel value readers follow channelValuesTick', () => {
  it('colour control: shows a value written in place after markChannelsDirty', async () => {
    const store = await engineStore();
    const f = Fixture.createRGBFixture('c1');
    const Comp = (await import('./FixtureColorControl.vue')).default;
    const w = mount(Comp, { props: { channelSections: sectionOf([f], ['RED', 'GREEN', 'BLUE']), activeStep: 0 } });
    await flushPromises();
    expect(modelOf(w, 'pm.colorInput')).toEqual({ r: 1, g: 1, b: 1 });

    writeStep0(f.channels[0]!, 0);
    store.markChannelsDirty();
    await nextTick();
    expect(modelOf(w, 'pm.colorInput')).toEqual({ r: 0, g: 1, b: 1 });
  }, 30_000);

  it('pan/tilt control: shows a value written in place after flushEngineOutput', async () => {
    const store = await engineStore();
    const f = movingHead('m1');
    const Comp = (await import('./FixturePanTiltControl.vue')).default;
    const w = mount(Comp, { props: { channelSections: sectionOf([f], ['PAN', 'TILT']), activeStep: 0 } });
    await flushPromises();
    expect(modelOf(w, 'pm.xyInput')).toEqual({ x: 0, y: 0 });

    writeStep0(f.channels[0]!, 255);
    store.flushEngineOutput();
    await nextTick();
    expect(modelOf(w, 'pm.xyInput')).toEqual({ x: 1, y: 0 });
  }, 30_000);

  it('property control (fader): shows a value written in place after markChannelsDirty', async () => {
    const store = await engineStore();
    const f = Fixture.createRGBFixture('p1');
    const dimmer = f.channels[3]!;
    const Comp = (await import('./FixturePropertyControl.vue')).default;
    const w = mount(Comp, { props: { type: 'DIMMER', fixtures: [f], activeStep: 0 } });
    await flushPromises();
    expect(modelOf(w, 'pm.fader')).toBe(0);

    writeStep0(dimmer, 200);
    store.markChannelsDirty();
    await nextTick();
    await nextTick();
    expect(modelOf(w, 'pm.fader')).toBe(200);
  }, 30_000);

  // ── Steps / effect panel ──────────────────────

  it('steps chaser of the active effect: step count follows markChannelsDirty', async () => {
    const store = await engineStore();
    const f = Fixture.createRGBFixture('s1');
    const { useEffectEditorStore } = await import('~/stores/effect-editor-store');
    const { useActiveEffect } = await import('~/composables/effects/use-active-effect');
    useEffectEditorStore().setPanelContext('color', [f]);
    const active = useActiveEffect();
    expect(active.stepsChaser.value?.stepsCount).toBe(1);

    for (const ch of f.channels) {
      ch.chaserConfig.stepsCount = 3;
      ch.chaserConfig.stepValues.push(0, 0);
    }
    store.markChannelsDirty();
    await nextTick();
    expect(active.stepsChaser.value?.stepsCount).toBe(3);
  });

  it('chaser steps of the properties panel: activeChaserConfig follows markChannelsDirty', async () => {
    const store = await engineStore();
    const f = Fixture.createRGBFixture('s2');
    const { useChaserSteps } = await import('./composables/use-chaser-steps');
    const { useChaserHistory } = await import('./composables/use-chaser-history');
    const props = { fixtures: [f], activeTab: 'color' };
    let steps: ReturnType<typeof useChaserSteps> | null = null;
    // Inside a component: the composables use the effect editor / history.
    mount(defineComponent({
      setup() {
        steps = useChaserSteps(props, undefined, useChaserHistory(props, undefined), () => {});
        return () => h('div');
      },
    }));
    expect(steps!.activeChaserConfig.value.activeEditStep).toBe(0);

    for (const ch of f.channels) {
      ch.chaserConfig.stepsCount = 2;
      ch.chaserConfig.activeEditStep = 1;
      ch.chaserConfig.stepValues.push(0);
    }
    store.markChannelsDirty();
    await nextTick();
    expect(steps!.activeChaserConfig.value.stepsCount).toBe(2);
    expect(steps!.activeChaserConfig.value.activeEditStep).toBe(1);
  });

  // ── Presets ───────────────────────────────────

  it('presets sidebar: the unsaved-changes list follows markChannelsDirty', async () => {
    const store = await engineStore();
    const f = Fixture.createRGBFixture('u1');
    // The app's defaults: RGB 255 (default 0) count as programmed; start from defaults.
    for (const ch of f.channels) ch.chaserConfig.stepValues = [ch.defaultValue];
    store.sceneNodes = [f];
    const Comp = (await import('./PresetsSidebar.vue')).default;
    const w = mount(Comp, { props: { fixtures: [f], nodes: [f] }, global: { stubs: { ClientOnly: true } } });
    await flushPromises();
    expect(w.text()).toContain('No changes in programmer');

    writeStep0(f.channels[0]!, 128);
    store.markChannelsDirty();
    await nextTick();
    expect(w.text()).not.toContain('No changes in programmer');
  }, 30_000);

  // ── Extension scope views ─────────────────────

  it('channel scope view: value follows markChannelsDirty', async () => {
    const store = await engineStore();
    const f = Fixture.createRGBFixture('v1');
    const view = computed(() => channelView(f, 3).value);
    expect(view.value).toBe(0);

    writeStep0(f.channels[3]!, 42);
    store.markChannelsDirty();
    expect(view.value).toBe(42);
  });
});

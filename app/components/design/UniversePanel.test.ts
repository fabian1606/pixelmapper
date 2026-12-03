/**
 * UniversePanel: of a universe's 512 faders only the visible window is
 * mounted, a universe change reuses the mounted faders, and scrolling to a
 * channel uses its computed position.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { defineComponent, h, nextTick, onMounted, reactive, shallowRef } from 'vue';
import type { ChannelGroup, ChannelInfo } from './universe-channel-groups';
import { FADER_STRIDE, layoutGroups } from './universe-panel-window';

const store = reactive({
  selectedIds: shallowRef<Set<string | number>>(new Set()),
  clearOverride: vi.fn(),
});
vi.mock('~/stores/engine-store', () => ({ useEngineStore: () => store }));

/** One 510-channel strip plus two unassigned channels per universe. */
function groupsFor(universe: number): ChannelGroup[] {
  const info = (i: number, assigned: boolean): ChannelInfo => ({
    dmxAddress: (universe - 1) * 512 + i + 1,
    localAddress: i + 1,
    bufferIndex: (universe - 1) * 512 + i,
    fixture: assigned ? ({ id: universe, name: `Strip ${universe}` } as ChannelInfo['fixture']) : null,
    channel: null,
    isAssigned: assigned,
  });
  return [
    { label: `Strip ${universe}`, isAssigned: true, channels: Array.from({ length: 510 }, (_, i) => info(i, true)) },
    { label: 'Unbelegt', isAssigned: false, channels: [info(510, false), info(511, false)] },
  ];
}
vi.mock('~/composables/use-universe-inspector', () => ({
  useUniverseInspector: () => ({ buildChannelGroups: groupsFor, setOverride: vi.fn(), isOverridden: () => false }),
}));

/** Fader stub that counts its mounts. */
let faderMounts = 0;
vi.mock('./DmxChannelFader.vue', () => ({
  default: defineComponent({
    props: { channelInfo: { type: Object, required: true }, isOverridden: Boolean, active: Boolean },
    setup(props) {
      onMounted(() => { faderMounts += 1; });
      return () => h('div', { class: 'fader-stub' }, String((props.channelInfo as ChannelInfo).bufferIndex));
    },
  }),
}));

const { default: UniversePanel } = await import('./UniversePanel.vue');

/** Run the pending animation frame callbacks. */
let frames: FrameRequestCallback[] = [];
function flushFrames() {
  const pending = frames;
  frames = [];
  for (const cb of pending) cb(0);
}

beforeEach(() => {
  faderMounts = 0;
  frames = [];
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
  vi.stubGlobal('cancelAnimationFrame', () => {});
});

describe('UniversePanel', () => {
  it('mounts only the faders of the visible window', async () => {
    const wrapper = mount(UniversePanel, { props: { universe: 1, active: true } });
    const faders = wrapper.findAll('.fader-stub');
    expect(faders.length).toBeGreaterThan(40);
    expect(faders.length).toBeLessThan(100);
    expect(faders[0]!.text()).toBe('0');
    // The content keeps the full scroll width.
    const content = wrapper.element.firstElementChild as HTMLElement;
    expect(content.style.width).toBe(`${layoutGroups(groupsFor(1)).total}px`);
  });

  it('moves the window with the scroll position, one update per frame', async () => {
    const wrapper = mount(UniversePanel, { props: { universe: 1, active: true } });
    const el = wrapper.element as HTMLElement;
    el.scrollLeft = 300 * FADER_STRIDE;
    await wrapper.trigger('scroll');
    await wrapper.trigger('scroll');
    expect(frames).toHaveLength(1);
    flushFrames();
    await nextTick();
    const shown = wrapper.findAll('.fader-stub').map(f => Number(f.text()));
    expect(shown.length).toBeLessThan(100);
    expect(shown[0]).toBeLessThanOrEqual(300);
    expect(shown[shown.length - 1]).toBeGreaterThan(300);
    // The slice sits at its position inside the strip.
    const row = wrapper.find('.fader-stub').element.parentElement as HTMLElement;
    expect(row.style.paddingLeft).toBe(`${shown[0]! * FADER_STRIDE}px`);
  });

  it('reuses the mounted faders when the universe changes', async () => {
    const wrapper = mount(UniversePanel, { props: { universe: 1, active: true } });
    const mounted = faderMounts;
    (wrapper.element as HTMLElement).scrollLeft = 0;
    await wrapper.setProps({ universe: 7 });
    expect(faderMounts).toBe(mounted);
    expect(wrapper.find('.fader-stub').text()).toBe(String(6 * 512));
    expect(wrapper.text()).toContain('Strip 7');
  });

  it('returns to the first channel on a universe change', async () => {
    const wrapper = mount(UniversePanel, { props: { universe: 1, active: true } });
    const el = wrapper.element as HTMLElement;
    el.scrollLeft = 300 * FADER_STRIDE;
    await wrapper.trigger('scroll');
    flushFrames();
    await wrapper.setProps({ universe: 2 });
    expect(el.scrollLeft).toBe(0);
    expect(wrapper.find('.fader-stub').text()).toBe(String(512));
  });

  it('scrolls to the computed position of a channel that is not mounted', () => {
    const wrapper = mount(UniversePanel, { props: { universe: 3, active: true } });
    const el = wrapper.element as HTMLElement;
    const scrollTo = vi.fn();
    el.scrollTo = scrollTo as unknown as typeof el.scrollTo;
    (wrapper.vm as unknown as { scrollToChannel(i: number): void }).scrollToChannel(2 * 512 + 400);
    expect(scrollTo).toHaveBeenCalledWith({ left: 400 * FADER_STRIDE + 12, behavior: 'smooth' });
  });
});

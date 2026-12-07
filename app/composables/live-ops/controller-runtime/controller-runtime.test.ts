/**
 * Controller runtime with mocked stores and a fake driver: the hardware
 * works and its LEDs follow the twin's state without the twin component
 * being mounted (any page of the project), LEDs are resent when the driver
 * becomes `connected`, one press causes one coalesced LED pass, unassigned
 * pads stay dark, and a device follows the active live page.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reactive, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import type { LivePage } from '~/utils/live/types';
import type { Preset } from '~/utils/engine/preset-types';
import type { ControlFeedback, ControlInputEvent } from '~/utils/controllers/types';

// ── Mocks ────────────────────────────────────────────────────────────────────
/** The fake APC with an SVG rect per button, so a mounted twin wires real rigs. */
vi.mock('~/utils/controllers/catalog', async () => {
  const f = await import('~/utils/live/twin-page.fixture');
  const controls = f.FAKE_APC.controls.map(c => (c.type === 'button' ? { ...c, svgId: `b-${c.id}` } : c));
  const rects = controls.filter(c => c.svgId)
    .map(c => `<rect id="${c.svgId}" x="${c.rect.x}" y="${c.rect.y}" width="${c.rect.w}" height="${c.rect.h}" fill="#222"/>`).join('');
  const def = { ...f.FAKE_APC, controls, svg: `<svg viewBox="0 0 100 120">${rects}</svg>` };
  return { getControllerDefinition: (key: string) => (key === f.FAKE_APC_KEY ? def : null) };
});
/** Counts the LED passes of the runtime's sessions (each creates one coalesced flush). */
const repaintRuns = { n: 0 };
vi.mock('~/utils/live/led-feedback', async (importOriginal) => {
  const actual = await importOriginal<typeof import('~/utils/live/led-feedback')>();
  return {
    ...actual,
    createCoalescedFlush: <P extends string>(run: (parts: ReadonlySet<P>) => void) =>
      actual.createCoalescedFlush<P>((parts) => { repaintRuns.n++; run(parts); }),
  };
});
vi.mock('~/utils/live/sections', async (importOriginal) => {
  const actual = await importOriginal<typeof import('~/utils/live/sections')>();
  return { ...actual, resolveSectionSource: vi.fn(actual.resolveSectionSource) };
});
const liveStore = reactive({
  activePage: null as LivePage | null,
  activePageId: 'page-1',
  activeSectionMembers: new Map<string, Set<string>>(),
  selectedWidgetIds: new Set<string>(),
  selectedControlId: null as string | null,
  selectedSectionId: null as string | null,
  isolatedSectionId: null as string | null,
  sectionMappingMode: null as string | null,
});
const engineStore = reactive({
  savedPresets: [] as Preset[],
  selectedPresetId: null as string | null,
  flatFixtures: [] as never[],
  engine: { globalBpm: { value: 120 } },
  speedMultiplier: 1,
  masterLevel: 1,
});
/** Like the real store: drivers in a reactive Map (the runtime unwraps them with toRaw). */
const controllerStore = {
  drivers: reactive(new Map<string, FakeDriver>()),
  getBindingFor(id: string) { return controllerStore.drivers.get(id) ?? null; },
};
/** Section presses seen by the mocked section binding. */
const sectionPresses: string[] = [];
vi.mock('~/stores/live-mode-store', () => ({ useLiveModeStore: () => liveStore }));
vi.mock('~/stores/engine-store', () => ({ useEngineStore: () => engineStore }));
vi.mock('~/stores/live-bus-store', () => ({ useLiveBusStore: () => ({ dispatch: () => {} }) }));
vi.mock('~/stores/controller-store', () => ({ useControllerStore: () => controllerStore }));
vi.mock('~/composables/live-ops/live-widget-ops', () => ({ onWidgetTrigger: () => () => {}, onWidgetSlide: () => () => {} }));
vi.mock('~/composables/live-ops/twin-state-hub', () => ({ registerTwinState: () => () => {} }));
vi.mock('~/components/engine/commands/live-widget-commands', () => ({ SetSectionMembersCommand: class {} }));
vi.mock('~/components/engine/composables/use-history', () => ({ useHistory: () => ({ execute: () => {} }) }));
vi.mock('~/composables/live-ops/apply-mapping', () => ({ applyMapping: () => {} }));
vi.mock('~/composables/live-ops/button-runtime', () => ({
  isButtonActive: () => false,
  hasPendingLongPress: () => false,
  longPressProgress: () => null,
  pressButton: () => {},
  releaseButton: () => {},
}));
/** Section press as the real one does for a 'press' section: latch the member, switch the preset. */
vi.mock('~/composables/live-ops/use-section-binding', () => ({
  sectionPress: ({ widgetId, controlId }: { widgetId: string; controlId: string }) => {
    sectionPresses.push(controlId);
    if (controlId !== 'pad-7-1') return false;
    liveStore.activeSectionMembers = new Map([['s-all', new Set([`${widgetId}::${controlId}`])]]);
    engineStore.selectedPresetId = 'p-blue';
    return true;
  },
  sectionRelease: () => true,
}));

/** Driver stand-in: status ref, recorded LED writes, injectable input. */
class FakeDriver {
  status = ref('disconnected');
  sent: ControlFeedback[] = [];
  private listeners = new Set<(e: ControlInputEvent) => void>();
  sendFeedback(fb: ControlFeedback) { this.sent.push(fb); }
  onInput(cb: (e: ControlInputEvent) => void) { this.listeners.add(cb); return () => this.listeners.delete(cb); }
  emit(e: ControlInputEvent) { for (const cb of this.listeners) cb(e); }
  /** Last LED state sent for a control. */
  last(controlId: string) { return this.sent.filter(s => s.controlId === controlId).at(-1)?.state; }
}

const { resolveSectionSource } = await import('~/utils/live/sections');
const { fixturePage, fixturePresets } = await import('~/utils/live/twin-page.fixture');
const { startControllerRuntime, stopControllerRuntime, twinPressed } = await import('./index');
const { default: LiveControllerTwinWidget } = await import('~/components/live/LiveControllerTwinWidget.vue');
const resolveSpy = vi.mocked(resolveSectionSource);
const BUTTON_COUNT = 72;

let driver: FakeDriver;
beforeEach(() => {
  liveStore.activePage = fixturePage();
  liveStore.activeSectionMembers = new Map();
  engineStore.savedPresets = fixturePresets();
  engineStore.selectedPresetId = 'p-red-v1';
  driver = new FakeDriver();
  controllerStore.drivers.clear();
  // The reactive Map's value type unwraps `status`; at runtime it stores the raw driver like the real store.
  controllerStore.drivers.set('inst-1', driver as never);
  resolveSpy.mockClear();
  repaintRuns.n = 0;
  sectionPresses.length = 0;
});
afterEach(() => stopControllerRuntime());

/** Starts the runtime the way the project layout does — no twin component mounted. */
async function start() {
  startControllerRuntime();
  await flushPromises();
}

describe('controller runtime LED feedback', () => {
  it('sends nothing while disconnected and every LED once connected', async () => {
    await start();
    expect(driver.sent).toHaveLength(0);

    driver.status.value = 'connected';
    await flushPromises();
    expect(new Set(driver.sent.map(s => s.controlId)).size).toBe(BUTTON_COUNT);
    expect(driver.sent).toHaveLength(BUTTON_COUNT);
  });

  it('resends every LED after a reconnect (replug)', async () => {
    driver.status.value = 'connected';
    await start();
    // Already connected at start → all LEDs sent once.
    expect(driver.sent).toHaveLength(BUTTON_COUNT);

    driver.status.value = 'disconnected';
    await flushPromises();
    driver.status.value = 'connected';
    await flushPromises();
    expect(driver.sent).toHaveLength(2 * BUTTON_COUNT);
  });

  it('resends every LED again once a freshly connected device has settled', async () => {
    vi.useFakeTimers();
    try {
      await start();
      driver.status.value = 'connected';
      await vi.advanceTimersByTimeAsync(0);
      expect(driver.sent).toHaveLength(BUTTON_COUNT);
      // Writes may have been lost while the device booted / the port opened: two full resends.
      await vi.advanceTimersByTimeAsync(400);
      expect(driver.sent).toHaveLength(2 * BUTTON_COUNT);
      await vi.advanceTimersByTimeAsync(1100);
      expect(driver.sent).toHaveLength(3 * BUTTON_COUNT);
      // Unplugged before a resend is due: nothing more goes out.
      driver.status.value = 'disconnected';
      await vi.advanceTimersByTimeAsync(0);
      driver.status.value = 'connected';
      await vi.advanceTimersByTimeAsync(0);
      driver.status.value = 'disconnected';
      await vi.advanceTimersByTimeAsync(2000);
      expect(driver.sent).toHaveLength(4 * BUTTON_COUNT);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps unassigned pads black and shows assigned ones in their color', async () => {
    driver.status.value = 'connected';
    await start();
    // Row 1 has no child, no section: dark (was full white before).
    expect(driver.last('pad-1-0')).toBe('off');
    expect(driver.last('scene-0')).toBe('off');
    // Own color, default "dim" look: green at ~30 %.
    expect(driver.last('pad-0-0')).toEqual({ type: 'rgb', r: 0, g: 77, b: 0 });
  });

  it('one hardware press → one LED pass, each section resolved at most once, only changed LEDs sent', async () => {
    driver.status.value = 'connected';
    await start();
    driver.sent = [];
    resolveSpy.mockClear();
    repaintRuns.n = 0;

    driver.emit({ controlId: 'pad-7-1', type: 'press', value: 1 });
    await flushPromises();

    expect(repaintRuns.n).toBe(1);
    expect(resolveSpy.mock.calls.length).toBeLessThanOrEqual(liveStore.activePage!.sections!.length);
    expect(driver.sent.some(s => s.controlId === 'pad-7-1')).toBe(true);
    expect(driver.sent.length).toBeLessThan(BUTTON_COUNT / 2);
  });
});

describe('controller runtime independent of the twin component', () => {
  it('presses run and the pressed state is shared with a twin mounted later', async () => {
    driver.status.value = 'connected';
    await start();

    driver.emit({ controlId: 'pad-2-5', type: 'press', value: 1 });
    await flushPromises();
    expect(sectionPresses).toContain('pad-2-5');
    expect(twinPressed('twin').has('pad-2-5')).toBe(true);

    // The live page opens: the twin shows the held pad without having seen the press.
    const wrapper = mount(LiveControllerTwinWidget, {
      props: { widget: liveStore.activePage!.widgets.find(w => w.id === 'twin')!, pageId: 'page-1', editMode: false },
      attachTo: document.body,
    });
    await flushPromises();
    driver.sent = [];
    wrapper.unmount();
    await flushPromises();

    // Twin gone (other page of the app): hardware still works, LEDs still update.
    driver.emit({ controlId: 'pad-2-5', type: 'release', value: 0 });
    driver.emit({ controlId: 'pad-7-1', type: 'press', value: 1 });
    await flushPromises();
    expect(twinPressed('twin').has('pad-2-5')).toBe(false);
    expect(driver.sent.some(s => s.controlId === 'pad-7-1')).toBe(true);
  });

  it('follows the active live page: no twin there → inert, back → works again', async () => {
    driver.status.value = 'connected';
    await start();

    driver.sent = [];
    liveStore.activePage = { ...fixturePage(), id: 'page-2', widgets: [] };
    await flushPromises();
    // The device is blanked instead of showing the old page.
    expect(driver.sent).toHaveLength(BUTTON_COUNT);
    expect(driver.sent.every(s => s.state === 'off')).toBe(true);
    driver.emit({ controlId: 'pad-2-5', type: 'press', value: 1 });
    await flushPromises();
    expect(sectionPresses).toHaveLength(0);

    liveStore.activePage = fixturePage();
    await flushPromises();
    driver.emit({ controlId: 'pad-2-6', type: 'press', value: 1 });
    await flushPromises();
    expect(sectionPresses).toEqual(['pad-2-6']);
  });

  it('ignores a release whose press it never saw (e.g. pressed before a page switch)', async () => {
    await start();
    driver.emit({ controlId: 'pad-2-5', type: 'release', value: 0 });
    await flushPromises();
    expect(twinPressed('twin').size).toBe(0);
  });
});

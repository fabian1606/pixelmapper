/**
 * Controller twin widget (ADR 0005 P0), mounted with mocked stores and a
 * fake driver: LEDs are resent when the driver becomes `connected`, nothing
 * counts as sent while it is not, and one hardware press causes exactly one
 * coalesced repaint that resolves each section at most once.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { reactive, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import type { LivePage } from '~/utils/live/types';
import type { Preset } from '~/utils/engine/preset-types';
import type { ControlFeedback, ControlInputEvent } from '~/utils/controllers/types';

// ── Mocks ────────────────────────────────────────────────────────────────────
/** The fake APC with an SVG rect per button, so the widget wires real rigs. */
vi.mock('~/utils/controllers/catalog', async () => {
  const f = await import('~/utils/live/twin-page.fixture');
  const controls = f.FAKE_APC.controls.map(c => (c.type === 'button' ? { ...c, svgId: `b-${c.id}` } : c));
  const rects = controls.filter(c => c.svgId)
    .map(c => `<rect id="${c.svgId}" x="${c.rect.x}" y="${c.rect.y}" width="${c.rect.w}" height="${c.rect.h}" fill="#222"/>`).join('');
  const def = { ...f.FAKE_APC, controls, svg: `<svg viewBox="0 0 100 120">${rects}</svg>` };
  return { getControllerDefinition: (key: string) => (key === f.FAKE_APC_KEY ? def : null) };
});
/** Counts the widget's coalesced repaint passes (it creates one flush). */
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
/** Like the real store: drivers in a reactive Map (the widget unwraps them with toRaw). */
const controllerStore = {
  drivers: reactive(new Map<string, FakeDriver>()),
  getBindingFor(id: string) { return controllerStore.drivers.get(id) ?? null; },
};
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
}

const { resolveSectionSource } = await import('~/utils/live/sections');
const { fixturePage, fixturePresets } = await import('~/utils/live/twin-page.fixture');
const { default: LiveControllerTwinWidget } = await import('./LiveControllerTwinWidget.vue');
const resolveSpy = vi.mocked(resolveSectionSource);
const BUTTON_COUNT = 72;

/** Mounts the twin of the fixture page bound to `inst-1`. */
async function mountTwin() {
  const page = liveStore.activePage!;
  const wrapper = mount(LiveControllerTwinWidget, {
    props: { widget: page.widgets.find(w => w.id === 'twin')!, pageId: 'page-1', editMode: false },
    attachTo: document.body,
  });
  await flushPromises();
  return wrapper;
}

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
});

describe('LiveControllerTwinWidget LED feedback', () => {
  it('sends nothing while disconnected and every LED once connected', async () => {
    const wrapper = await mountTwin();
    expect(driver.sent).toHaveLength(0);

    driver.status.value = 'connected';
    await flushPromises();
    expect(new Set(driver.sent.map(s => s.controlId)).size).toBe(BUTTON_COUNT);
    expect(driver.sent).toHaveLength(BUTTON_COUNT);
    wrapper.unmount();
  });

  it('resends every LED after a reconnect (replug)', async () => {
    driver.status.value = 'connected';
    const wrapper = await mountTwin();
    // Already connected at mount → all LEDs sent once.
    expect(driver.sent).toHaveLength(BUTTON_COUNT);

    driver.status.value = 'disconnected';
    await flushPromises();
    driver.status.value = 'connected';
    await flushPromises();
    expect(driver.sent).toHaveLength(2 * BUTTON_COUNT);
    wrapper.unmount();
  });

  it('one hardware press → one repaint, each section resolved at most once, only changed LEDs sent', async () => {
    driver.status.value = 'connected';
    const wrapper = await mountTwin();
    driver.sent = [];
    resolveSpy.mockClear();
    repaintRuns.n = 0;

    driver.emit({ controlId: 'pad-7-1', type: 'press', value: 1 });
    await flushPromises();

    expect(repaintRuns.n).toBe(1);
    expect(resolveSpy.mock.calls.length).toBeLessThanOrEqual(liveStore.activePage!.sections!.length);
    // The pressed pad lights up; the preset switch re-colors the variant row (s-var keeps its shared color).
    expect(driver.sent.some(s => s.controlId === 'pad-7-1')).toBe(true);
    expect(driver.sent.length).toBeLessThan(BUTTON_COUNT / 2);
    wrapper.unmount();
  });
});

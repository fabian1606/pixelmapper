/**
 * AddressGrid component: windowed rendering at 2,000 universes, click
 * selection and drag-and-drop patching (live address label, conflict
 * highlighting, command on drop).
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { reactive, shallowRef, ref, nextTick, watch, watchEffect } from 'vue';

// Nuxt auto-imports used by the component.
Object.assign(globalThis, { watch, watchEffect });

/** Minimal fixture with the derived universe / local address of the real class. */
class TestFixture {
  name: string;
  fixtureType = '';
  source = undefined;
  constructor(public id: number, public channels: unknown[], public startAddress: number) { this.name = `F${id}`; }
  get universe() { return Math.floor((this.startAddress - 1) / 512) + 1; }
  get localAddress() { return ((this.startAddress - 1) % 512) + 1; }
}

const flat = shallowRef<TestFixture[]>([]);
const store = reactive({
  flatFixtures: flat,
  selectedIds: shallowRef<Set<string | number>>(new Set()),
  bufferRevision: ref(0),
  getOutputBuffer: () => new Uint8Array(0),
  // Change feed of the real store: "unknown" every time (indexes rebuild per change).
  fixtureListVersion: () => 0,
  subscribeModelChanges: () => ({ take: () => null, close: () => {} }),
});
const executed: { fixture: TestFixture; before: number; after: number }[] = [];

vi.mock('~/stores/engine-store', () => ({ useEngineStore: () => store }));
vi.mock('~/components/engine/composables/use-history', () => ({
  useHistory: () => ({ execute: (c: { execute(): void }) => c.execute() }),
}));
vi.mock('~/components/engine/commands/update-dmx-command', () => ({
  UpdateDmxCommand: class {
    constructor(private f: TestFixture, private a: number, private b: number) {}
    execute() { executed.push({ fixture: this.f, before: this.a, after: this.b }); this.f.startAddress = this.b; }
  },
}));
vi.mock('~/utils/extensions/fixture-change-guard', () => ({ requestFixtureChanges: async () => true }));

const { default: AddressGrid } = await import('./AddressGrid.vue');

/** Observer stubs (happy-dom has no layout). */
class StubObserver { observe() {} unobserve() {} disconnect() {} }

/** Scene: `universes` × `perUniverse` RGB fixtures packed from channel 1. */
function scene(universes: number, perUniverse: number) {
  const list: TestFixture[] = [];
  let id = 0;
  for (let u = 1; u <= universes; u++) {
    for (let i = 0; i < perUniverse; i++) list.push(new TestFixture(++id, [{}, {}, {}], (u - 1) * 512 + 1 + i * 3));
  }
  return list;
}

/** Pointer event with coordinates / modifiers (happy-dom lacks PointerEvent init for some fields). */
function pointer(type: string, init: { x?: number; y?: number; shift?: boolean } = {}) {
  const e = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: init.x ?? 0, clientY: init.y ?? 0, shiftKey: init.shift ?? false });
  Object.assign(e, { pointerId: 1 });
  return e;
}

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', StubObserver);
  vi.stubGlobal('ResizeObserver', StubObserver);
  executed.length = 0;
  store.selectedIds = new Set();
  // Strips are 30 cells (960 px) wide, rows 32 px.
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(960);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, right: 960, bottom: 576, width: 960, height: 576, x: 0, y: 0, toJSON() {} } as DOMRect);
  Element.prototype.setPointerCapture = () => {};
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('AddressGrid', () => {
  it('renders only a window of rows at 2,000 universes; spacers keep the total height', async () => {
    flat.value = scene(2000, 4);
    const wrapper = mount(AddressGrid, { props: { active: true } });
    await flushPromises();
    const rows = wrapper.findAll('[data-universe]');
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(10);
    expect(wrapper.findAll('[data-buf-idx]').length).toBeLessThan(10 * 512);
    // 2000 rows of ceil(512 / 30) * 32 = 576 px: spacers stand for the rest.
    // The flex gap comes from computed style (no Tailwind in happy-dom → 0).
    const gap = parseFloat(getComputedStyle(wrapper.find('.flex-col.gap-2').element).rowGap) || 0;
    const spacers = wrapper.findAll('[aria-hidden="true"]');
    expect(spacers.length).toBeGreaterThan(0);
    const spacerTotal = spacers.reduce((s, el) => s + parseFloat((el.element as HTMLElement).style.height), 0);
    const n = spacers.length + rows.length;
    expect(spacerTotal + rows.length * 576 + (n - 1) * gap).toBe(2000 * 576 + 1999 * gap);
    wrapper.unmount();
  });

  it('selects on click (Shift toggles) and clears on an empty cell', async () => {
    flat.value = scene(2, 4);
    const wrapper = mount(AddressGrid, { props: { active: true } });
    await flushPromises();
    const strip = wrapper.find('[data-universe-labels="1"]');
    const cells = strip.findAll(':scope > div');
    // Channel 4 = fixture 2.
    cells[3]!.element.dispatchEvent(pointer('pointerdown'));
    strip.element.dispatchEvent(pointer('pointerup'));
    expect([...store.selectedIds]).toEqual([2]);
    cells[0]!.element.dispatchEvent(pointer('pointerdown'));
    strip.element.dispatchEvent(pointer('pointerup', { shift: true }));
    expect([...store.selectedIds].sort()).toEqual([1, 2]);
    // Empty cell (channel 100).
    strip.element.dispatchEvent(pointer('pointerup'));
    expect(store.selectedIds.size).toBe(0);
    wrapper.unmount();
  });

  it('drags with live address label + conflict marking and patches on drop', async () => {
    flat.value = scene(1, 4);
    const wrapper = mount(AddressGrid, { props: { active: true } });
    await flushPromises();
    const strip = wrapper.find('[data-universe-labels="1"]');
    const cells = () => strip.findAll(':scope > div');
    // Grab fixture 1 (channels 1–3) at x=10, y=10.
    cells()[0]!.element.dispatchEvent(pointer('pointerdown', { x: 10, y: 10 }));
    // Onto fixture 2 (channel 4): conflict, red label "4".
    strip.element.dispatchEvent(pointer('pointermove', { x: 10 + 3 * 32, y: 10 }));
    await nextTick();
    let label = wrapper.find('.z-50');
    expect(label.text()).toBe('4');
    expect(label.classes()).toContain('bg-red-600');
    // Second row, column 5 → channel 35: free.
    strip.element.dispatchEvent(pointer('pointermove', { x: 10 + 4 * 32, y: 10 + 32 }));
    await nextTick();
    label = wrapper.find('.z-50');
    expect(label.text()).toBe('35');
    expect(label.classes()).toContain('bg-primary');
    strip.element.dispatchEvent(pointer('pointerup', { x: 10 + 4 * 32, y: 10 + 32 }));
    await flushPromises();
    expect(executed).toHaveLength(1);
    expect(executed[0]!.before).toBe(1);
    expect(executed[0]!.after).toBe(35);
    wrapper.unmount();
  });

  it('does not patch on a conflicting drop', async () => {
    flat.value = scene(1, 4);
    const wrapper = mount(AddressGrid, { props: { active: true } });
    await flushPromises();
    const strip = wrapper.find('[data-universe-labels="1"]');
    strip.findAll(':scope > div')[0]!.element.dispatchEvent(pointer('pointerdown', { x: 10, y: 10 }));
    strip.element.dispatchEvent(pointer('pointermove', { x: 10 + 5 * 32, y: 10 }));
    strip.element.dispatchEvent(pointer('pointerup', { x: 10 + 5 * 32, y: 10 }));
    await flushPromises();
    expect(executed).toHaveLength(0);
    wrapper.unmount();
  });
  it('holds visible-universe reports back while a programmatic scroll runs', async () => {
    vi.useFakeTimers();
    // Observer stub that lets the test report rows as visible.
    let report: (entries: unknown[]) => void = () => {};
    vi.stubGlobal('IntersectionObserver', class {
      constructor(cb: (entries: unknown[]) => void) { report = cb; }
      observe() {} unobserve() {} disconnect() {}
    });
    Element.prototype.scrollIntoView = () => {};
    flat.value = scene(8, 4);
    const wrapper = mount(AddressGrid, { props: { active: true } });
    await flushPromises();
    await nextTick();
    const row = (u: number) => ({ target: wrapper.find(`[data-universe="${u}"]`).element, isIntersecting: true });
    const reported = () => (wrapper.emitted('update:visibleUniverse') ?? []).map(e => e[0]);
    const sc = wrapper.find('.overflow-y-auto').element;

    report([row(2)]);
    expect(reported()).toEqual([2]);

    // The dropdown chose universe 7: rows passed on the way are not reported.
    (wrapper.vm as unknown as { scrollToUniverse(u: number): void }).scrollToUniverse(7);
    report([row(3)]);
    vi.advanceTimersByTime(150);
    sc.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(150);
    report([row(5), row(7)]);
    expect(reported()).toEqual([2]);

    // No scroll event for a while: the scroll arrived, reports flow again.
    vi.advanceTimersByTime(250);
    report([row(6)]);
    expect(reported()).toEqual([2, 6]);

    // The user takes over a running programmatic scroll.
    (wrapper.vm as unknown as { scrollToUniverse(u: number): void }).scrollToUniverse(1);
    report([row(4)]);
    sc.dispatchEvent(new Event('wheel'));
    report([row(3)]);
    expect(reported()).toEqual([2, 6, 3]);
    wrapper.unmount();
    vi.useRealTimers();
  });
});

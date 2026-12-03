/**
 * AddressGrid scaling: the cost of a mounted universe row must not grow with
 * its 512 cells in Vue — counted, not timed: vnodes created per row on mount
 * stay a small constant (the cells are DOM, written by `AddressGridStrip`),
 * and selection changes / drag moves create no vnodes per cell.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { reactive, shallowRef, ref, nextTick, watch, watchEffect } from 'vue';

// Nuxt auto-imports used by the component.
Object.assign(globalThis, { watch, watchEffect });

/** Vnodes created through the runtime helpers compiled templates call. */
const counter = { vnodes: 0 };
vi.mock('vue', async (importOriginal) => {
  const m = await importOriginal<typeof import('vue')>();
  /** Wraps a vnode factory so every call is counted. */
  const counted = <T extends (...a: never[]) => unknown>(fn: T) => ((...a: Parameters<T>) => {
    counter.vnodes++;
    return fn(...a);
  }) as T;
  return {
    ...m,
    createElementVNode: counted(m.createElementVNode),
    createVNode: counted(m.createVNode),
    createElementBlock: counted(m.createElementBlock),
    createBlock: counted(m.createBlock),
    createCommentVNode: counted(m.createCommentVNode),
    createTextVNode: counted(m.createTextVNode),
  };
});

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
  fixtureListVersion: () => 0,
  subscribeModelChanges: () => ({ take: () => null, close: () => {} }),
});
vi.mock('~/stores/engine-store', () => ({ useEngineStore: () => store }));
vi.mock('~/components/engine/composables/use-history', () => ({ useHistory: () => ({ execute: () => {} }) }));
vi.mock('~/components/engine/commands/update-dmx-command', () => ({ UpdateDmxCommand: class {} }));
vi.mock('~/utils/extensions/fixture-change-guard', () => ({ requestFixtureChanges: async () => true }));

const { default: AddressGrid } = await import('./AddressGrid.vue');
const { AddressGridStrip } = await import('./address-grid-strip');
const { JUMP_SETTLE_MS } = await import('./address-grid-window');

/**
 * ResizeObserver that reports like a browser after layout: every observed
 * element once after `observe` (its initial size), then on `deliver()`.
 * Rows are 576 px high (30 cells per row × 32 px).
 */
class LayoutObserver {
  static all: LayoutObserver[] = [];
  private pending = new Set<Element>();
  constructor(private cb: (entries: unknown[]) => void) { LayoutObserver.all.push(this); }
  observe(el: Element) { this.pending.add(el); }
  unobserve(el: Element) { this.pending.delete(el); }
  disconnect() { this.pending.clear(); }
  /** Reports the pending (newly observed) elements, as after a frame's layout. */
  static deliver() {
    for (const o of LayoutObserver.all) {
      const entries = [...o.pending].filter(el => el.isConnected).map(target => ({
        target,
        contentRect: { width: 960, height: 576 },
        borderBoxSize: [{ inlineSize: 960, blockSize: 576 }],
      }));
      o.pending.clear();
      if (entries.length) o.cb(entries);
    }
  }
}

/** Observer stubs (happy-dom has no layout). */
class StubObserver { observe() {} unobserve() {} disconnect() {} }

/** `universes` universes of 100 RGB fixtures each (300 of 512 channels used). */
function scene(universes: number) {
  const list: TestFixture[] = [];
  let id = 0;
  for (let u = 1; u <= universes; u++) {
    for (let i = 0; i < 100; i++) list.push(new TestFixture(++id, [{}, {}, {}], (u - 1) * 512 + 1 + i * 3));
  }
  return list;
}

/** Pointer event with coordinates. */
function pointer(type: string, x = 0, y = 0) {
  const e = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y });
  Object.assign(e, { pointerId: 1 });
  return e;
}

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', StubObserver);
  vi.stubGlobal('ResizeObserver', StubObserver);
  store.selectedIds = new Set();
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(960);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, right: 960, bottom: 576, width: 960, height: 576, x: 0, y: 0, toJSON() {} } as DOMRect);
  Element.prototype.setPointerCapture = () => {};
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** Vnodes created by mounting a grid of `universes` rows (all rendered: ≤ 64). */
async function mountCount(universes: number) {
  flat.value = scene(universes);
  counter.vnodes = 0;
  const wrapper = mount(AddressGrid, { props: { active: true } });
  await flushPromises();
  return { wrapper, vnodes: counter.vnodes };
}

describe('AddressGrid scaling', () => {
  it('creates a constant, small number of vnodes per mounted row (not per cell)', async () => {
    const small = await mountCount(4);
    expect(small.wrapper.findAll('[data-buf-idx]')).toHaveLength(4 * 512);
    small.wrapper.unmount();
    const large = await mountCount(16);
    expect(large.wrapper.findAll('[data-buf-idx]')).toHaveLength(16 * 512);
    // Per extra row: row, label, strip, texts, handlers — formerly ~3,200 (≈ 6 per cell).
    const perRow = (large.vnodes - small.vnodes) / (16 - 4);
    expect(perRow).toBeLessThanOrEqual(20);
    large.wrapper.unmount();
  }, 60_000);

  it('selection changes and drag moves create no per-cell vnodes', async () => {
    const { wrapper } = await mountCount(16);
    counter.vnodes = 0;
    store.selectedIds = new Set([5]);
    await nextTick();
    expect(wrapper.findAll('[data-universe-labels="1"] .z-10.pointer-events-none[style*="border"]')).toHaveLength(3);
    const strip = wrapper.find('[data-universe-labels="1"]');
    strip.findAll(':scope > div')[0]!.element.dispatchEvent(pointer('pointerdown', 10, 10));
    for (let i = 1; i <= 10; i++) {
      strip.element.dispatchEvent(pointer('pointermove', 10 + i * 32, 10 + 32 * 10));
      await nextTick();
    }
    expect(wrapper.find('.z-50').exists()).toBe(true);
    // Formerly a full re-render of every cell of every row per change (~3,200 vnodes per row each).
    expect(counter.vnodes).toBe(0);
    wrapper.unmount();
  }, 60_000);

  it('scrolling mounts the new rows once: no cell rebuilds of mounted rows, no layout reads', async () => {
    // Browser-like sizes: an element outside the document has no width (a
    // strip mounted with its row is attached to the row before the row is
    // inserted), the scroll viewport is 576 px high.
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.isConnected ? 960 : 0;
    });
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(576);
    const rects = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect');
    LayoutObserver.all = [];
    vi.stubGlobal('ResizeObserver', LayoutObserver);
    const rebuilds = vi.spyOn(AddressGridStrip.prototype as unknown as { rebuildStatic: () => void }, 'rebuildStatic');
    // The settle timer runs when the test says so (happy-dom jumps are slower than it).
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] });
    const created = vi.spyOn(AddressGridStrip.prototype as unknown as { createEntry: () => void }, 'createEntry');

    flat.value = scene(500);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const wrapper = mount(AddressGrid, { props: { active: true }, attachTo: host });
    await flushPromises();
    LayoutObserver.deliver();
    await flushPromises();
    const sc = wrapper.element.querySelector('.overflow-y-auto') as HTMLElement;
    const startRows = wrapper.findAll('[data-universe]').length;
    expect(startRows).toBeGreaterThan(0);
    rebuilds.mockClear();
    created.mockClear();
    rects.mockClear();

    // 10 jumps through the list: every jump mounts a fresh window of rows.
    for (let i = 1; i <= 10; i++) {
      sc.scrollTop = Math.round(i * 49 * 576);
      sc.dispatchEvent(new Event('scroll'));
      await flushPromises();
      LayoutObserver.deliver();
      await flushPromises();
      const first = Number(wrapper.find('[data-universe]').attributes('data-universe'));
      expect(first).toBeGreaterThan(i * 45);
    }
    // Each jump builds the cells of its new rows once (formerly: a strip
    // mounted outside the document measured width 0 → one cell per row, so
    // every mounted row was rebuilt for 1 cell per row and back again) —
    // and only of the visible rows (576 px viewport = at most 2 rows of
    // 576 px; formerly ± one viewport of overscan: 4 rows).
    expect(rebuilds).not.toHaveBeenCalled();
    expect(created.mock.calls.length).toBeLessThanOrEqual(10 * 2 * 512);
    expect(wrapper.findAll('[data-universe]').length).toBeLessThanOrEqual(2);
    // Once the jumps settle, the overscan rows follow (window as before).
    vi.advanceTimersByTime(JUMP_SETTLE_MS + 50);
    await flushPromises();
    LayoutObserver.deliver();
    await flushPromises();
    expect(wrapper.findAll('[data-universe]').length).toBeGreaterThanOrEqual(3);
    expect(rebuilds).not.toHaveBeenCalled();
    // Row heights come from the observer entries, not from forced layout reads.
    expect(rects).not.toHaveBeenCalled();
    wrapper.unmount();
    host.remove();
    vi.useRealTimers();
  }, 60_000);

  it('a grid mounted hidden builds no cells; shown, it builds the visible rows once', async () => {
    let hidden = true;
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.isConnected && !hidden ? 960 : 0;
    });
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => (hidden ? 0 : 576));
    LayoutObserver.all = [];
    vi.stubGlobal('ResizeObserver', LayoutObserver);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] });
    const rebuilds = vi.spyOn(AddressGridStrip.prototype as unknown as { rebuildStatic: () => void }, 'rebuildStatic');
    const created = vi.spyOn(AddressGridStrip.prototype as unknown as { createEntry: () => void }, 'createEntry');
    flat.value = scene(500);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const wrapper = mount(AddressGrid, { props: { active: true }, attachTo: host });
    await flushPromises();
    // Hidden (v-show): no width → no cells (formerly built for a guessed width, rebuilt on show).
    expect(created).not.toHaveBeenCalled();
    hidden = false;
    // Shown: the observers report the sizes after layout.
    for (const o of LayoutObserver.all) (o as unknown as { pending: Set<Element> }).pending = new Set(document.querySelectorAll('[data-universe], [data-universe-labels], .overflow-y-auto'));
    LayoutObserver.deliver();
    await flushPromises();
    LayoutObserver.deliver();
    await flushPromises();
    // The visible rows (576 px viewport, 576 px rows: 2) are built once, nothing rebuilt.
    expect(wrapper.findAll('[data-buf-idx]').length).toBeLessThanOrEqual(2 * 512);
    expect(created.mock.calls.length).toBe(wrapper.findAll('[data-buf-idx]').length);
    expect(rebuilds).not.toHaveBeenCalled();
    // The overscan rows follow once settled.
    vi.advanceTimersByTime(JUMP_SETTLE_MS + 50);
    await flushPromises();
    LayoutObserver.deliver();
    await flushPromises();
    expect(wrapper.findAll('[data-universe]').length).toBeGreaterThanOrEqual(3);
    expect(rebuilds).not.toHaveBeenCalled();
    wrapper.unmount();
    host.remove();
    vi.useRealTimers();
  }, 60_000);
});

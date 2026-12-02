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
});

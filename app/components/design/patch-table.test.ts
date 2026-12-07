/**
 * PatchTable windowing in happy-dom (no layout): rows render in patch order,
 * only a window of them is in the DOM, the rest is a spacer row, hidden
 * width rows carry the column texts, and click selection is unchanged.
 * Pixel identity with the full table is verified in real browsers.
 */
import { describe, expect, it, vi } from 'vitest';
import { nextTick, reactive, shallowRef } from 'vue';
import { mount } from '@vue/test-utils';

/** Minimal fixture with the fields PatchTable reads. */
class FakeFixture {
  manufacturer = '';
  fixtureType = '';
  name: string;
  constructor(public id: number, public startAddress: number, public channels: unknown[] = [1, 2, 3]) {
    this.name = `Fixture ${id}`;
  }
  get universe() { return Math.floor((this.startAddress - 1) / 512) + 1; }
  get localAddress() { return ((this.startAddress - 1) % 512) + 1; }
}

const store = reactive({
  flatFixtures: shallowRef<FakeFixture[]>([]),
  selectedIds: shallowRef<Set<string | number>>(new Set()),
});
vi.mock('~/stores/engine-store', () => ({ useEngineStore: () => store }));

const { default: PatchTable } = await import('./PatchTable.vue');

/** n fixtures in reverse address order (the table must sort them). */
function setFixtures(n: number) {
  store.flatFixtures = Array.from({ length: n }, (_, i) => new FakeFixture(n - i, 1 + (n - 1 - i) * 3));
}

/** Data rows (auxiliary width/spacer rows excluded). */
const dataRows = (w: ReturnType<typeof mount>) => w.findAll('tbody > tr:not([data-table-aux])');

describe('PatchTable', () => {
  it('renders a sorted window plus a bottom spacer for large tables', async () => {
    setFixtures(1000);
    const w = mount(PatchTable, { attachTo: document.body });
    await nextTick();
    const rows = dataRows(w);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(100);
    expect(rows[0]!.text()).toContain('#1');
    expect(rows[0]!.text()).toContain('Fixture 1');
    expect(rows[1]!.text()).toContain('Fixture 2');
    // Spacer below the window; hidden width rows hold the widest texts.
    expect(w.findAll('tbody > tr[data-table-aux]').length).toBeGreaterThanOrEqual(2);
    expect(w.find('tbody > tr[aria-hidden="true"][data-table-aux]').exists()).toBe(true);
    w.unmount();
  });

  it('keeps click / modifier-click selection', async () => {
    setFixtures(5);
    store.selectedIds = new Set();
    const w = mount(PatchTable, { attachTo: document.body });
    await nextTick();
    await dataRows(w)[1]!.trigger('click');
    expect([...store.selectedIds]).toEqual([2]);
    await dataRows(w)[3]!.trigger('click', { metaKey: true });
    expect([...store.selectedIds].sort()).toEqual([2, 4]);
    await dataRows(w)[1]!.trigger('click', { shiftKey: true });
    expect([...store.selectedIds]).toEqual([4]);
    await nextTick();
    expect(dataRows(w)[3]!.classes()).toContain('bg-amber-400/15');
    w.unmount();
  });

  it('shows the empty state without width or spacer rows', async () => {
    setFixtures(0);
    const w = mount(PatchTable, { attachTo: document.body });
    await nextTick();
    expect(w.text()).toContain('No fixtures patched yet.');
    expect(w.findAll('tbody > tr[data-table-aux]').length).toBe(0);
    w.unmount();
  });
});

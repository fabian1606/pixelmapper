/**
 * The fixture sidebar's windowed scene tree, mounted in happy-dom with a
 * simulated scroll geometry (happy-dom has no layout): the rows mounted for a
 * scroll position, and the tree-wide row behaviours that must also reach rows
 * that are scrolled out (F2 rename, canvas-hover scroll, "Show original",
 * expand / collapse, rename staying mounted).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, nextTick } from 'vue';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { Fixture } from '~/utils/engine/core/fixture';
import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';
import { resetRegistry } from '~/utils/extensions/registry';
import { useCanvasHoverStore } from '~/stores/canvas-hover-store';
import { buildSceneLayout, windowIndices } from './fixture-sidebar-layout';
import { JUMP_OVERSCAN_DELAY_MS, OVERSCAN_PX } from './fixture-sidebar-viewport';
import { useSidebarReveal } from './composables/use-sidebar-reveal';

// ── Environment ──────────────────────────────────
beforeAll(() => {
  vi.stubGlobal('Worker', class { postMessage() {} terminate() {} onmessage = null; onerror = null; });
  vi.stubGlobal('useRoute', () => ({ params: { id: 'p1' }, path: '/project/p1' }));
  vi.stubGlobal('useSupabaseClient', () => ({}));
  vi.stubGlobal('useSupabaseUser', () => ({ value: null }));
});

/** Calls of `scrollIntoView`: [row id, options]. */
let scrolled: [string | null, ScrollIntoViewOptions | undefined][] = [];

beforeEach(() => {
  setActivePinia(createPinia());
  resetRegistry();
  scrolled = [];
  Element.prototype.scrollIntoView = function (this: Element, opts?: boolean | ScrollIntoViewOptions) {
    scrolled.push([this.getAttribute('data-scene-node-id'), opts as ScrollIntoViewOptions]);
  };
});

let wrapper: VueWrapper | null = null;
afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  document.body.innerHTML = '';
});

const NuxtLink = defineComponent({ props: ['to'], setup: (_, { slots }) => () => h('a', slots.default?.()) });
const global = { stubs: { NuxtLink, ClientOnly: true, SelectionInfoSection: true, PresetsSidebar: true } };

/** Pixels per layout unit in the simulated geometry. */
const UNIT = 4;
/** Offset of the root list inside the scroll container (PmPanel `p-2`). */
const LIST_OFFSET = 8;
/** Simulated height of the scroll container. */
const VIEW_PX = 400;

/** `count` fixtures `<prefix><i>`. */
function makeFixtures(count: number, prefix: string): Fixture[] {
  return Array.from({ length: count }, (_, i) => {
    const f = new Fixture(`${prefix}${i}`);
    f.name = `${prefix} ${i}`;
    return f;
  });
}

/** Mounts the sidebar on `nodes`. */
async function mountSidebar(nodes: SceneNode[], selectedIds = new Set<string | number>()) {
  const { SidebarProvider } = await import('@/components/ui/sidebar');
  const FixtureSidebar = (await import('./FixtureSidebar.vue')).default;
  const fixtures = nodes.flatMap(n => (n instanceof FixtureGroup ? n.getAllFixtures() : [n as Fixture]));
  wrapper = mount(() => h(SidebarProvider, () => h(FixtureSidebar, { nodes, selectedIds, fixtures })), { global, attachTo: document.body });
  await flushPromises();
  return wrapper;
}

/** Simulates the container scrolled to `scrollTop` px and fires `scroll`. */
async function scrollTo(nodes: SceneNode[], scrollTop: number) {
  const content = document.querySelector<HTMLElement>('[data-sidebar="content"]')!;
  const menu = document.querySelector<HTMLElement>('[data-sidebar="menu"]')!;
  const total = buildSceneLayout(nodes).totalUnits;
  Object.defineProperty(content, 'clientHeight', { value: VIEW_PX, configurable: true });
  content.getBoundingClientRect = () => ({ top: 0, bottom: VIEW_PX, height: VIEW_PX } as DOMRect);
  // The list moves with the container's scroll position (also programmatic scrolls).
  content.scrollTop = scrollTop;
  menu.getBoundingClientRect = () => ({ top: LIST_OFFSET - content.scrollTop, height: total * UNIT } as DOMRect);
  content.dispatchEvent(new Event('scroll'));
  await flushPromises();
}

/** Waits for the next animation frame (hover scrolls run once per frame) and the renders after it. */
async function nextFrame() {
  await new Promise(r => requestAnimationFrame(() => r(undefined)));
  await flushPromises();
}

/** Ids of the mounted rows, in DOM order. */
const rowIds = () => [...document.querySelectorAll('[data-scene-node-id]')].map(e => e.getAttribute('data-scene-node-id'));

describe('windowed scene tree', { timeout: 60_000 }, () => {
  it('mounts exactly the rows of the scrolled-to window (root list)', async () => {
    const nodes = makeFixtures(2000, 'f');
    await mountSidebar(nodes);
    await scrollTo(nodes, 40_000);
    const top = (40_000 - LIST_OFFSET) / UNIT;
    const expected = windowIndices(buildSceneLayout(nodes).root, {
      top: top - OVERSCAN_PX / UNIT,
      bottom: top + (VIEW_PX + OVERSCAN_PX) / UNIT,
    }).map(i => `f${i}`);
    expect(rowIds()).toEqual(expected);
    // Row at the top of the view (40,000 px / 36 px per row ≈ 1111).
    expect(rowIds()).toContain('f1111');
    expect(rowIds()).not.toContain('f0');
    // Spacers stand in for the rest, with the skipped rows' height.
    const spacers = [...document.querySelectorAll<HTMLElement>('[data-sidebar="menu"] > li[aria-hidden="true"]')];
    expect(spacers).toHaveLength(2);
    expect(spacers[0]!.style.height).toBe(`calc(var(--spacing, 0.25rem) * ${Number(expected[0]!.slice(1)) * 9 - 1})`);
  });

  it('windows the children of a large expanded group', async () => {
    const kids = makeFixtures(20_000, 'c');
    const group = new FixtureGroup('g', 'Big');
    for (const k of kids) group.addChild(k);
    const nodes = [group];
    await mountSidebar(nodes);
    expect(rowIds().length).toBeLessThan(100);
    await scrollTo(nodes, 360_000);
    const ids = rowIds();
    // The group row (it contains the visible children) + children near 10,000.
    expect(ids[0]).toBe('g');
    expect(ids).toContain('c9999');
    expect(ids).not.toContain('c0');
    expect(ids.length).toBeLessThan(100);
  });

  it('expand / collapse via the chevron updates FixtureGroup.expanded and the rows', async () => {
    const group = new FixtureGroup('g', 'G');
    for (const k of makeFixtures(3, 'k')) group.addChild(k);
    group.expanded = false;
    await mountSidebar([group]);
    expect(rowIds()).toEqual(['g']);
    document.querySelector<HTMLButtonElement>('[data-scene-node-id="g"] button')!.click();
    await flushPromises();
    expect(group.expanded).toBe(true);
    expect(rowIds()).toEqual(['g', 'k0', 'k1', 'k2']);
  });

  it('F2 renames a selected row that is scrolled out (pinned + focused)', async () => {
    const nodes = makeFixtures(2000, 'f');
    await mountSidebar(nodes, new Set(['f1500']));
    expect(rowIds()).not.toContain('f1500');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2' }));
    await flushPromises();
    const input = document.querySelector<HTMLInputElement>('[data-scene-node-id="f1500"] input[data-scene-rename]');
    expect(input).not.toBeNull();
    expect(input!.value).toBe('f 1500');
    await new Promise(r => setTimeout(r, 80));
    expect(document.activeElement).toBe(input);
    // Enter commits through history.
    input!.value = 'Renamed';
    input!.dispatchEvent(new Event('input'));
    input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await flushPromises();
    expect(nodes[1500]!.name).toBe('Renamed');
    expect(document.querySelector('input[data-scene-rename]')).toBeNull();
  });

  it('a row being renamed stays mounted when scrolled away', async () => {
    const nodes = makeFixtures(2000, 'f');
    await mountSidebar(nodes);
    await document.querySelector<HTMLElement>('[data-scene-node-id="f3"] span[title]')!.dispatchEvent(new MouseEvent('dblclick'));
    await flushPromises();
    await scrollTo(nodes, 50_000);
    expect(rowIds()).toContain('f3');
    expect(document.querySelector('[data-scene-node-id="f3"] input[data-scene-rename]')).not.toBeNull();
  });

  it('canvas hover scrolls a scrolled-out row into view (nearest), selected rows only on swap', async () => {
    const nodes = makeFixtures(2000, 'f');
    await mountSidebar(nodes, new Set(['f900']));
    const hover = useCanvasHoverStore();
    hover.setHovered('f1700');
    await nextFrame();
    // No measured scroll geometry (happy-dom): the row element is scrolled into view.
    expect(scrolled).toEqual([['f1700', { block: 'nearest' }]]);
    // Selected row: no scroll, unless it is the swap partner.
    hover.setHovered('f900');
    await nextFrame();
    expect(scrolled).toHaveLength(1);
    hover.setHovered('f900', true);
    await nextFrame();
    expect(scrolled[1]).toEqual(['f900', { block: 'nearest' }]);
  });

  it('canvas hover scrolls from the layout: same position as scrollIntoView(nearest), the row is not pinned or measured', async () => {
    const nodes = makeFixtures(2000, 'f');
    await mountSidebar(nodes);
    const content = document.querySelector<HTMLElement>('[data-sidebar="content"]')!;
    Object.defineProperty(content, 'scrollHeight', { value: LIST_OFFSET + buildSceneLayout(nodes).totalUnits * UNIT + 8, configurable: true });
    await scrollTo(nodes, 0);
    const hover = useCanvasHoverStore();
    // Row 1700: top 8 + 1700 * 36 = 61,208 px, bottom 61,240 → below the view: align the bottom edge.
    hover.setHovered('f1700');
    await nextFrame();
    expect(scrolled).toEqual([]);
    expect(content.scrollTop).toBe(LIST_OFFSET + 1700 * 9 * UNIT + 8 * UNIT - VIEW_PX);
    // A jump: just the visible rows of the new position are mounted (the
    // hovered row at its bottom edge), nothing pinned …
    const visible = Math.ceil(VIEW_PX / (9 * UNIT)) + 1;
    let ids = rowIds();
    expect(ids).toContain('f1700');
    expect(ids).not.toContain('f0');
    expect(ids.length).toBeLessThanOrEqual(visible);
    // … the overscan follows once the jumps settle: the window of a user scroll to there.
    await new Promise(r => setTimeout(r, JUMP_OVERSCAN_DELAY_MS + 20));
    await flushPromises();
    const top = (content.scrollTop - LIST_OFFSET) / UNIT;
    ids = rowIds();
    expect(ids).toEqual(windowIndices(buildSceneLayout(nodes).root, {
      top: top - OVERSCAN_PX / UNIT,
      bottom: top + (VIEW_PX + OVERSCAN_PX) / UNIT,
    }).map(i => `f${i}`));
    // Above the view: align the top edge.
    hover.setHovered('f100');
    await nextFrame();
    expect(content.scrollTop).toBe(LIST_OFFSET + 100 * 9 * UNIT);
    // Already fully visible: no scroll ('nearest').
    hover.setHovered('f102');
    await nextFrame();
    expect(content.scrollTop).toBe(LIST_OFFSET + 100 * 9 * UNIT);
    expect(scrolled).toEqual([]);
  });

  it('hover changes within one frame scroll once, ending where consecutive nearest scrolls end', async () => {
    const nodes = makeFixtures(2000, 'f');
    await mountSidebar(nodes);
    const content = document.querySelector<HTMLElement>('[data-sidebar="content"]')!;
    Object.defineProperty(content, 'scrollHeight', { value: LIST_OFFSET + buildSceneLayout(nodes).totalUnits * UNIT + 8, configurable: true });
    await scrollTo(nodes, 0);
    let writes = 0;
    let pos = 0;
    Object.defineProperty(content, 'scrollTop', { get: () => pos, set: (v: number) => { writes++; pos = v; }, configurable: true });
    const hover = useCanvasHoverStore();
    // Down to 1700 (bottom aligned), then up to 1690 (top aligned from there).
    hover.setHovered('f1700');
    await nextTick();
    hover.setHovered('f1690');
    await nextTick();
    hover.setHovered('f2');
    await nextTick();
    hover.setHovered('f1690');
    await nextFrame();
    expect(writes).toBe(1);
    // f1700 bottom-aligned, f1690 above → top-aligned, f2 → top, f1690 below → bottom-aligned.
    expect(pos).toBe(LIST_OFFSET + 1690 * 9 * UNIT + 8 * UNIT - VIEW_PX);
    expect(rowIds()).toContain('f1690');
  });

  it('"Show original" scrolls to and flashes an unmounted row', async () => {
    const kids = makeFixtures(3000, 'c');
    const group = new FixtureGroup('g', 'G');
    for (const k of kids) group.addChild(k);
    await mountSidebar([group]);
    useSidebarReveal().reveal(kids[2500]!);
    await flushPromises();
    expect(scrolled).toEqual([['c2500', { block: 'center', behavior: 'smooth' }]]);
    expect(document.querySelector('[data-scene-node-id="c2500"]')!.className).toContain('ring-2');
  });

  it('"Show original" into a collapsed group expands it (like before: no scroll)', async () => {
    const kids = makeFixtures(5, 'c');
    const group = new FixtureGroup('g', 'G');
    for (const k of kids) group.addChild(k);
    group.expanded = false;
    await mountSidebar([group]);
    useSidebarReveal().reveal(kids[2]!);
    await flushPromises();
    expect(group.expanded).toBe(true);
    expect(rowIds()).toContain('c2');
    expect(scrolled).toEqual([]);
  });

  it('link rows render after the children', async () => {
    const group = new FixtureGroup('g', 'G');
    for (const k of makeFixtures(2, 'k')) group.addChild(k);
    const other = new Fixture('o');
    group.addLink(other);
    await mountSidebar([group, other]);
    const order = [...document.querySelectorAll('[data-scene-node-id],[data-scene-link-id]')]
      .map(e => e.getAttribute('data-scene-node-id') ?? `link:${e.getAttribute('data-scene-link-id')}`);
    expect(order).toEqual(['g', 'k0', 'k1', 'link:o', 'o']);
  });
});

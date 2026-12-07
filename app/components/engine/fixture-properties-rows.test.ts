/**
 * Channel rows of the property panel at strip scale (1,000,000-channel
 * projects: strips of 170 RGB heads = 510 rows each):
 * - `collectColorFixtures` answers exactly like the former per-entry scan
 *   (kept below as reference) and grows linearly with the heads;
 * - long sections render only the rows around the visible area, with
 *   spacers that keep every row position and the total height; short
 *   sections render every row as before; the focused row stays rendered;
 * - a mounted RED row still drives every RED of the strip.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick, ref } from 'vue';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { Fixture } from '~/utils/engine/core/fixture';
import type { Channel } from '~/utils/engine/core/channel';
import type { ChannelSection } from './composables/use-channel-sections';
import { useChannelSections } from './composables/use-channel-sections';
import { collectColorFixtures, type ColorFixtureData } from './color-fixtures';
import { channelRowRange, gapSpacerHeight, ROW_WINDOW_MIN } from './channel-row-window';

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

// ── Fixtures ────────────────────────────────────

/** A plain chaser config with one step. */
function chaser(value: number): Channel['chaserConfig'] {
  return {
    stepValues: [value], stepsCount: 1, activeEditStep: 0, isPlaying: false,
    stepDuration: { mode: 'beat', timeMs: 1000, beatValue: 1, beatOffset: 0 },
    fadeDuration: { mode: 'beat', timeMs: 0, beatValue: 0, beatOffset: 0 },
  };
}

/** One channel (COLOR role for the colour types). */
function channel(type: Channel['type'], addressOffset: number, name?: string): Channel {
  const color = type === 'RED' || type === 'GREEN' || type === 'BLUE';
  return {
    type, addressOffset, role: color ? 'COLOR' : 'NONE', colorValue: '#ffffff', defaultValue: 0,
    chaserConfig: chaser(addressOffset % 256), ...(name !== undefined ? { oflChannelName: name } : {}),
  } as Channel;
}

/** A pixel strip of `heads` RGB heads (channel names as the OFL matrices: Red / Green / Blue). */
function strip(id: string, heads: number): Fixture {
  const chs: Channel[] = [];
  for (let h = 0; h < heads; h++) {
    chs.push(channel('RED', h * 3, 'Red'), channel('GREEN', h * 3 + 1, 'Green'), channel('BLUE', h * 3 + 2, 'Blue'));
  }
  const f = new Fixture(id, chs);
  f.name = 'Strip';
  return f;
}

/** Sections of the colour tab for the fixtures, as the panel builds them. */
function colorSections(fixtures: Fixture[]): ChannelSection[] {
  return useChannelSections(ref('color'), () => fixtures).channelSections.value;
}

// ── Reference: the former colour collection ─────

/** The former `colorFixtures` computed of `FixtureColorControl.vue`. */
function collectColorFixturesScan(sections: readonly ChannelSection[]): ColorFixtureData[] {
  const map = new Map<string, ColorFixtureData>();
  for (const section of sections) {
    for (const entry of section.entries) {
      if (!['RED', 'GREEN', 'BLUE', 'COLOR_WHEEL'].includes(entry.channelType)) continue;
      for (const fixture of entry.fixtures) {
        const key = String(fixture.id);
        if (!map.has(key)) map.set(key, { fixture, redChs: [], greenChs: [], blueChs: [] });
        const fd = map.get(key)!;
        for (const ch of fixture.channels) {
          if (ch.type !== entry.channelType) continue;
          if ((ch.oflChannelName ?? ch.type) !== (entry.oflChannelName ?? entry.channelType)) continue;
          if (ch.type === 'RED' && !fd.redChs.includes(ch)) fd.redChs.push(ch);
          if (ch.type === 'GREEN' && !fd.greenChs.includes(ch)) fd.greenChs.push(ch);
          if (ch.type === 'BLUE' && !fd.blueChs.includes(ch)) fd.blueChs.push(ch);
          if (ch.type === 'COLOR_WHEEL') fd.wheelCh = ch;
        }
      }
    }
  }
  return [...map.values()].filter(fd => (fd.redChs.length > 0 && fd.greenChs.length > 0 && fd.blueChs.length > 0) || fd.wheelCh);
}

/** Small deterministic PRNG (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Same result: same fixtures, same channel objects in the same order, same wheel. */
function expectSameColorFixtures(a: ColorFixtureData[], b: ColorFixtureData[]): void {
  expect(a.length).toBe(b.length);
  a.forEach((fa, i) => {
    const fb = b[i]!;
    expect(fa.fixture).toBe(fb.fixture);
    for (const k of ['redChs', 'greenChs', 'blueChs'] as const) {
      expect(fa[k].length).toBe(fb[k].length);
      fa[k].forEach((ch, j) => expect(ch).toBe(fb[k][j]));
    }
    expect(fa.wheelCh).toBe(fb.wheelCh);
  });
}

describe('collectColorFixtures', () => {
  it('matches the former scan on random sections (repeated entries, wheels, shared ids)', () => {
    const rand = rng(7);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
    const types: Channel['type'][] = ['RED', 'GREEN', 'BLUE', 'COLOR_WHEEL', 'DIMMER'];
    const names = [undefined, 'Red', 'Color Wheel', 'Color Wheel 2', 'Green', 'Blue', 'X'];
    for (let round = 0; round < 300; round++) {
      const fixtures: Fixture[] = [];
      for (let i = 0; i < 1 + Math.floor(rand() * 5); i++) {
        const chs = Array.from({ length: 1 + Math.floor(rand() * 12) }, (_, k) => channel(pick(types), k, pick(names)));
        // Sometimes two fixture objects share an id.
        fixtures.push(new Fixture(rand() < 0.2 ? 'dup' : `f${i}`, chs));
      }
      const sections: ChannelSection[] = Array.from({ length: 1 + Math.floor(rand() * 3) }, () => ({
        name: '', showLabel: false,
        entries: Array.from({ length: Math.floor(rand() * 10) }, () => ({
          channelType: pick(types),
          oflChannelName: pick(names) as string,
          fixtures: fixtures.filter(() => rand() < 0.7),
        })),
      }));
      expectSameColorFixtures(collectColorFixtures(sections), collectColorFixturesScan(sections));
    }
  });

  it('matches the former scan on the panel sections of strips', () => {
    const sections = colorSections([strip('a', 12), strip('b', 12), strip('c', 5)]);
    expectSameColorFixtures(collectColorFixtures(sections), collectColorFixturesScan(sections));
  });

  it('grows linearly with the heads of a strip', () => {
    const time = (heads: number): number => {
      const sections = colorSections(Array.from({ length: 10 }, (_, i) => strip(`s${i}`, heads)));
      let best = Infinity;
      for (let r = 0; r < 3; r++) {
        const t = performance.now();
        collectColorFixtures(sections);
        best = Math.min(best, performance.now() - t);
      }
      return best;
    };
    const small = time(17);
    const large = time(170);
    // 10× the heads: linear ≈ 10×, the former scan ≈ 1000×.
    expect(large).toBeLessThan(small * 60 + 15);
  });
});

// ── Window math ─────────────────────────────────

describe('channel row window', () => {
  it('widens the window to the focused row', () => {
    expect(channelRowRange(10, 40, -1)).toEqual({ start: 10, end: 40 });
    expect(channelRowRange(10, 40, 20)).toEqual({ start: 10, end: 40 });
    expect(channelRowRange(10, 40, 3)).toEqual({ start: 3, end: 40 });
    expect(channelRowRange(10, 40, 90)).toEqual({ start: 10, end: 91 });
  });

  it('spacers replace the skipped rows minus the gap the list keeps', () => {
    expect(gapSpacerHeight(0, 42, 2)).toBe(0);
    expect(gapSpacerHeight(1, 42, 2)).toBe(40);
    expect(gapSpacerHeight(10, 42, 2)).toBe(418);
  });
});

// ── Mounted rows ────────────────────────────────

/** Row height and gap of the simulated layout (px). */
const ROW_H = 40;
const GAP = 2;
const VIEW_H = 600;

/**
 * Simulated block layout for the rows list: children stack with `GAP`
 * between them (rows `ROW_H` tall, spacers as tall as their style), the
 * list starts at the top of the scroll viewport minus its scroll offset.
 */
function installLayout(viewport: HTMLElement): void {
  Object.defineProperty(viewport, 'clientHeight', { configurable: true, get: () => VIEW_H });
  const rect = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: 100, width: 100, x: 0, y: top, toJSON() {} }) as DOMRect;
  const original = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this === viewport) return rect(0, VIEW_H);
    const list = listOf(viewport);
    if (!list) return original.call(this);
    const listTop = -viewport.scrollTop;
    if (this === list) return rect(listTop, 0);
    if (this.parentElement !== list) return original.call(this);
    let top = listTop;
    for (const child of list.children) {
      const h = (child as HTMLElement).dataset.rowSpacer ? parseFloat((child as HTMLElement).style.height) || 0 : ROW_H;
      if (child === this) return rect(top, h);
      top += h + GAP;
    }
    return original.call(this);
  });
}

/** The rows list (the component's root: the `space-y-0.5` container). */
function listOf(viewport: HTMLElement): HTMLElement | null {
  return viewport.querySelector<HTMLElement>('[class~="space-y-0.5"]');
}

/** Mounts the rows of `entries` inside a scroll viewport with the simulated layout. */
async function mountRows(entries: ChannelSection['entries']) {
  const Rows = (await import('./FixturePropertiesSectionRows.vue')).default;
  const viewport = document.createElement('div');
  viewport.dataset.slot = 'scroll-area-viewport';
  const host = document.createElement('div');
  host.dataset.testList = '';
  viewport.appendChild(host);
  document.body.appendChild(viewport);
  installLayout(viewport);
  const w = mount(Rows, { props: { entries, activeStep: 0 }, attachTo: host });
  await flushPromises();
  await nextTick();
  await flushPromises();
  return { w, viewport, list: listOf(viewport)! };
}

/** Indices of the rendered rows and their simulated tops. */
function renderedRows(list: HTMLElement): { index: number; top: number }[] {
  return [...list.children]
    .filter(c => !(c as HTMLElement).dataset.rowSpacer)
    .map(c => ({ index: Number((c as HTMLElement).dataset.rowIndex), top: c.getBoundingClientRect().top }));
}

/** Simulated content height of the list. */
function listHeight(list: HTMLElement): number {
  const last = list.lastElementChild!.getBoundingClientRect();
  return last.bottom - list.getBoundingClientRect().top;
}

describe('FixturePropertiesSectionRows', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders every row of a short section', async () => {
    const f = strip('short', Math.floor(ROW_WINDOW_MIN / 3));
    const sections = colorSections([f]);
    const { list } = await mountRows(sections[0]!.entries);
    expect(sections[0]!.entries.length).toBe(ROW_WINDOW_MIN - 1);
    expect(list.children.length).toBe(ROW_WINDOW_MIN - 1);
    expect(list.querySelector('[data-row-spacer]')).toBeNull();
  }, 30_000);

  it('renders only the rows around the view of a 170-head strip, at their full-list positions', async () => {
    const entries = colorSections([strip('big', 170)])[0]!.entries;
    expect(entries.length).toBe(510);
    const { list, viewport } = await mountRows(entries);
    const pitch = ROW_H + GAP;
    const fullHeight = entries.length * pitch - GAP;

    const check = () => {
      const rows = renderedRows(list);
      // A window, not the list: the view (600 px) plus ≥ 600 px overscan each side.
      expect(rows.length).toBeGreaterThan(VIEW_H / pitch);
      expect(rows.length).toBeLessThan(100);
      // Every rendered row sits where it sits in the full list.
      for (const r of rows) expect(r.top + viewport.scrollTop).toBe(r.index * pitch);
      expect(listHeight(list)).toBe(fullHeight);
      return rows;
    };
    expect(check()[0]!.index).toBe(0);

    // Scroll to the middle and to the end.
    for (const scrollTop of [10_000, fullHeight - VIEW_H]) {
      viewport.scrollTop = scrollTop;
      viewport.dispatchEvent(new Event('scroll'));
      await nextTick();
      await flushPromises();
      const rows = check();
      const first = Math.floor(scrollTop / pitch);
      expect(rows.some(r => r.index === first)).toBe(true);
    }
    expect(check().at(-1)!.index).toBe(entries.length - 1);
  }, 30_000);

  it('keeps the focused row rendered when it scrolls out of the window', async () => {
    const entries = colorSections([strip('focus', 170)])[0]!.entries;
    const { list, viewport } = await mountRows(entries);
    const input = list.querySelector<HTMLElement>('[data-row-index="2"] input');
    expect(input).not.toBeNull();
    input!.focus();
    input!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    viewport.scrollTop = 15_000;
    viewport.dispatchEvent(new Event('scroll'));
    await nextTick();
    await flushPromises();
    const rows = renderedRows(list);
    expect(rows[0]!.index).toBe(2);
    expect(document.activeElement).toBe(input);
    for (const r of rows) expect(r.top + viewport.scrollTop).toBe(r.index * (ROW_H + GAP));
  }, 30_000);

  it('a RED row drives every RED channel of the strips', async () => {
    const strips = [strip('r1', 170), strip('r2', 170)];
    const entries = colorSections(strips)[0]!.entries;
    const { list } = await mountRows(entries);
    const input = list.querySelector<HTMLInputElement>('[data-row-index="3"] input')!;
    input.value = '77';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    input.dispatchEvent(new FocusEvent('blur'));
    await flushPromises();
    for (const f of strips) {
      for (const ch of f.channels) {
        if (ch.type === 'RED') expect(ch.chaserConfig.stepValues[0]).toBe(77);
        else expect(ch.chaserConfig.stepValues[0]).toBe(ch.addressOffset % 256);
      }
    }
  }, 30_000);
});

// @vitest-environment node
/** Address grid windowing math: visible range, spacer items, 'nearest' scrolling. */
import { describe, expect, it } from 'vitest';
import { buildGridItems, FULL_RENDER_MAX_ROWS, isJump, nearestScrollTop, renderedRowRange, spacerHeight, visibleRowRange, type RowGeometry } from './address-grid-window';

const G: RowGeometry = { padTop: 8, rowHeight: 576, gap: 8 };
const STRIDE = G.rowHeight + G.gap;

/** Total list height (padding excluded) as laid out by a flex column with gaps. */
function layoutHeight(items: ReturnType<typeof buildGridItems>, geometry: RowGeometry) {
  const heights = items.map(i => (i.kind === 'row' ? geometry.rowHeight : i.height));
  return heights.reduce((a, b) => a + b, 0) + Math.max(0, heights.length - 1) * geometry.gap;
}

/** Top of each rendered row as laid out by a flex column with gaps. */
function rowTops(items: ReturnType<typeof buildGridItems>, geometry: RowGeometry) {
  const tops = new Map<number, number>();
  let y = geometry.padTop;
  for (const item of items) {
    if (item.kind === 'row') tops.set(item.universe, y);
    y += (item.kind === 'row' ? geometry.rowHeight : item.height) + geometry.gap;
  }
  return tops;
}

describe('visibleRowRange', () => {
  it('covers the viewport plus overscan, clamped', () => {
    expect(visibleRowRange(0, G, 0, 800, 800)).toEqual([0, -1]);
    expect(visibleRowRange(2000, G, 0, 800, 0)).toEqual([0, 1]);
    expect(visibleRowRange(2000, G, 0, 800, 800)).toEqual([0, 2]);
    expect(visibleRowRange(2000, G, 10 * STRIDE + 8, 800, 0)).toEqual([10, 11]);
    expect(visibleRowRange(2000, G, 10 * STRIDE + 8, 800, 800)).toEqual([8, 12]);
    expect(visibleRowRange(2000, G, 1e9, 800, 800)).toEqual([1999, 1999]);
    expect(visibleRowRange(3, G, 0, 0, 0)).toEqual([0, 0]);
  });

  it('includes every row that intersects the viewport', () => {
    for (let scroll = 0; scroll < 20 * STRIDE; scroll += 37) {
      const [first, last] = visibleRowRange(50, G, scroll, 700, 0);
      for (let i = 0; i < 50; i++) {
        const top = G.padTop + i * STRIDE;
        const intersects = top < scroll + 700 && top + G.rowHeight > scroll;
        if (intersects) expect(i >= first && i <= last).toBe(true);
      }
    }
  });
});

describe('buildGridItems', () => {
  const universes = Array.from({ length: 2000 }, (_, i) => i + 1);

  it('keeps total height and row positions of the full list', () => {
    const full = buildGridItems(universes, universes.map((_, i) => i), G);
    const fullTops = rowTops(full, G);
    for (const rendered of [[0, 1, 2], [500, 501, 502], [1997, 1998, 1999], [3, 4, 1500], [0, 1999]]) {
      const items = buildGridItems(universes, rendered, G);
      expect(layoutHeight(items, G)).toBeCloseTo(layoutHeight(full, G), 6);
      for (const [u, top] of rowTops(items, G)) expect(top).toBeCloseTo(fullTops.get(u)!, 6);
      expect(items.filter(i => i.kind === 'row').map(i => (i as { universe: number }).universe))
        .toEqual(rendered.map(i => universes[i]));
    }
  });

  it('spacer of n rows = n rows + (n - 1) gaps', () => {
    expect(spacerHeight(1, G)).toBe(576);
    expect(spacerHeight(3, G)).toBe(3 * 576 + 2 * 8);
  });

  it('renders the list without spacers when everything is in the window', () => {
    const items = buildGridItems([1, 2, 3], [0, 1, 2], G);
    expect(items.every(i => i.kind === 'row')).toBe(true);
  });
});

describe('nearestScrollTop', () => {
  it('follows the scrollIntoView "nearest" rule', () => {
    const vh = 800;
    // Fully visible → no scroll.
    expect(nearestScrollTop(0, G, 0, vh)).toBeNull();
    // Below → align bottom edge.
    expect(nearestScrollTop(5, G, 0, vh)).toBe(8 + 5 * STRIDE + 576 - vh);
    // Above → align top edge.
    expect(nearestScrollTop(2, G, 10 * STRIDE, vh)).toBe(8 + 2 * STRIDE);
    // Row taller than the viewport, below → align top; covering the viewport → none.
    const tall: RowGeometry = { padTop: 8, rowHeight: 2000, gap: 8 };
    expect(nearestScrollTop(3, tall, 0, vh)).toBe(8 + 3 * 2008);
    expect(nearestScrollTop(3, tall, 8 + 3 * 2008 + 100, vh)).toBeNull();
    // Taller, above (bottom inside the viewport) → align bottom.
    expect(nearestScrollTop(0, tall, 1500, vh)).toBe(8 + 2000 - vh);
  });
});

describe('renderedRowRange', () => {
  const geometry = { padTop: 8, rowHeight: 450, gap: 8 };

  it('renders every row of a small grid (the universe dropdown follows them as before windowing)', () => {
    // 40 universes, scrolled anywhere: all rows stay mounted and observed.
    for (const top of [0, 5000, 17_000]) expect(renderedRowRange(40, geometry, top, 530, 530)).toEqual([0, 39]);
    expect(renderedRowRange(FULL_RENDER_MAX_ROWS, geometry, 9000, 530, 530)).toEqual([0, FULL_RENDER_MAX_ROWS - 1]);
    expect(renderedRowRange(0, geometry, 0, 530, 530)).toEqual([0, -1]);
  });

  it('windows larger grids', () => {
    const count = FULL_RENDER_MAX_ROWS + 1;
    expect(renderedRowRange(count, geometry, 9000, 530, 530)).toEqual(visibleRowRange(count, geometry, 9000, 530, 530));
    expect(renderedRowRange(1961, geometry, 0, 530, 530)[1]).toBeLessThan(5);
  });
});

describe('isJump', () => {
  const geometry = { padTop: 8, rowHeight: 450, gap: 8 };

  it('is a jump when a visible row is outside the rendered range (windowed grids only)', () => {
    const rendered = renderedRowRange(1961, geometry, 9000, 530, 530);
    // Scrolling within the overscan: no jump.
    expect(isJump(1961, geometry, 9000 + 400, 530, rendered)).toBe(false);
    expect(isJump(1961, geometry, 9000 - 400, 530, rendered)).toBe(false);
    // Far away, or just past the overscan: jump.
    expect(isJump(1961, geometry, 500_000, 530, rendered)).toBe(true);
    expect(isJump(1961, geometry, 9000 + 1600, 530, rendered)).toBe(true);
    // Shown (viewport 0 → 530 px) with only the first row rendered: jump.
    expect(isJump(1961, geometry, 0, 530, [0, 0])).toBe(true);
    // Small grids render every row: never a jump.
    expect(isJump(40, geometry, 17_000, 530, [0, 39])).toBe(false);
  });
});

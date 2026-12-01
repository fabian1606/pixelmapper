/**
 * Windowing math of the address grid (`AddressGrid.vue`).
 *
 * All universe rows of the grid have the same height (same strip width →
 * same wrap of 512 cells), so the rows that intersect the viewport follow
 * from the scroll position alone. Rows outside the window are replaced by
 * spacer items whose height equals exactly the rows (and flex gaps) they
 * stand for, so the scroll height and every row position stay unchanged.
 */

/** Geometry of the row list (px). */
export interface RowGeometry {
  /** Padding above the first row. */
  padTop: number;
  /** Height of one universe row. */
  rowHeight: number;
  /** Flex gap between rows. */
  gap: number;
}

/** One item of the rendered list: a real universe row or a spacer. */
export type GridItem =
  | { kind: 'row'; key: string; universe: number }
  | { kind: 'spacer'; key: string; height: number };

/**
 * Index range [first, last] of the rows intersecting the viewport extended by
 * `overscan` px on both sides (clamped to the list; empty list → [0, -1]).
 */
export function visibleRowRange(
  count: number,
  geometry: RowGeometry,
  scrollTop: number,
  viewportHeight: number,
  overscan: number,
): [number, number] {
  if (count === 0) return [0, -1];
  const stride = geometry.rowHeight + geometry.gap;
  if (!(stride > 0)) return [0, count - 1];
  const top = scrollTop - overscan - geometry.padTop;
  const bottom = scrollTop + viewportHeight + overscan - geometry.padTop;
  const first = Math.min(count - 1, Math.max(0, Math.floor(top / stride)));
  const last = Math.min(count - 1, Math.max(first, Math.floor(bottom / stride)));
  return [first, last];
}

/**
 * Up to this many universes every row is rendered (no window), as before
 * windowing. The universe inspector's dropdown follows the rows an
 * IntersectionObserver reports during a smooth scroll; mounting rows while
 * the scroll runs makes its frames slower and its reports later, so the
 * dropdown landed on another universe than with all rows in the DOM. Small
 * grids (≤ 32k cells) keep the exact former behaviour; larger ones need the
 * window.
 */
export const FULL_RENDER_MAX_ROWS = 64;

/**
 * Rendered row range: every row up to `FULL_RENDER_MAX_ROWS`, else the rows
 * intersecting the viewport ± `overscan` (`visibleRowRange`).
 */
export function renderedRowRange(
  count: number,
  geometry: RowGeometry,
  scrollTop: number,
  viewportHeight: number,
  overscan: number,
): [number, number] {
  if (count <= FULL_RENDER_MAX_ROWS) return [0, count - 1];
  return visibleRowRange(count, geometry, scrollTop, viewportHeight, overscan);
}

/**
 * Height of a spacer replacing `rows` consecutive rows: the rows plus the gaps
 * between them (the flex gap before/after the spacer is still applied by the
 * layout itself).
 */
export function spacerHeight(rows: number, geometry: RowGeometry): number {
  return rows * geometry.rowHeight + (rows - 1) * geometry.gap;
}

/**
 * Rendered items: rows whose index is in `rendered` (sorted, unique),
 * everything in between collapsed into spacers.
 */
export function buildGridItems(universes: readonly number[], rendered: readonly number[], geometry: RowGeometry): GridItem[] {
  const items: GridItem[] = [];
  let next = 0;
  for (const index of rendered) {
    if (index < next || index >= universes.length) continue;
    if (index > next) {
      items.push({ kind: 'spacer', key: `s${next}`, height: spacerHeight(index - next, geometry) });
    }
    const universe = universes[index]!;
    items.push({ kind: 'row', key: `u${universe}`, universe });
    next = index + 1;
  }
  if (next < universes.length) {
    items.push({ kind: 'spacer', key: `s${next}`, height: spacerHeight(universes.length - next, geometry) });
  }
  return items;
}

/**
 * Scroll position that brings row `index` into view like
 * `scrollIntoView({ block: 'nearest' })` (CSSOM View "nearest" rule), or
 * null when it is already where 'nearest' leaves it.
 */
export function nearestScrollTop(index: number, geometry: RowGeometry, scrollTop: number, viewportHeight: number): number | null {
  const top = geometry.padTop + index * (geometry.rowHeight + geometry.gap);
  const bottom = top + geometry.rowHeight;
  const viewBottom = scrollTop + viewportHeight;
  const taller = geometry.rowHeight > viewportHeight;
  // Row covers the whole viewport, or is fully inside it: no scroll.
  if ((top <= scrollTop && bottom >= viewBottom) || (top >= scrollTop && bottom <= viewBottom)) return null;
  // Align the top edge.
  if ((top < scrollTop && !taller) || (bottom > viewBottom && taller)) return top;
  // Align the bottom edge.
  return bottom - viewportHeight;
}

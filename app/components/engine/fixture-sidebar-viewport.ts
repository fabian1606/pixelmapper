/**
 * Tracks which part of the fixture sidebar's scene tree is in (or near) the
 * viewport of its scroll container, in layout units relative to the top of
 * the root list (see `fixture-sidebar-layout.ts`).
 *
 * Updated synchronously from `scroll` events and from a `ResizeObserver` on
 * the container and the root list, so the rows of a new scroll position are
 * rendered before the frame is painted.
 *
 * Every measurement also remembers the scroll geometry (pixels per unit, the
 * root list's offset inside the scrolled content, scroll position and
 * height), so a row can be scrolled into view from its layout position
 * (`scrollUnitsIntoView`) without mounting or measuring the row.
 */
import { onBeforeUnmount, watch, type Ref, type ShallowRef } from 'vue';
import type { TreeViewport } from './fixture-sidebar-layout';

/** Extra range mounted above and below the visible part (px). */
export const OVERSCAN_PX = 600;

/**
 * After a programmatic jump (`scrollUnitsIntoView` to a far row) only the
 * visible rows are mounted at once; the overscan follows this long after the
 * last jump (canvas hover may jump every frame while the pointer moves).
 */
export const JUMP_OVERSCAN_DELAY_MS = 120;

/** Pixels per layout unit from the root font size (0.25rem); 4 when unknown. */
export function fallbackUnitPx(): number {
  if (typeof document === 'undefined') return 4;
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
  return rem > 0 ? rem / 4 : 4;
}

/** Viewport assumed before the container was measured: one window height. */
export function initialTreeViewport(): TreeViewport {
  const unit = fallbackUnitPx();
  const height = typeof window !== 'undefined' ? window.innerHeight : 1000;
  return { top: -OVERSCAN_PX / unit, bottom: (height + OVERSCAN_PX) / unit };
}

/** Scroll geometry of the container at the last measurement (px). */
export interface TreeScrollGeometry {
  /** Pixels per layout unit. */
  unit: number;
  /** Top of the root list below the top of the scrolled content (independent of the scroll position). */
  listOffset: number;
  /** Scroll position. */
  scrollTop: number;
  /** Height of the scrollport. */
  clientHeight: number;
}

/**
 * Scroll position that brings the box `[top, bottom)` (px in the scrolled
 * content) into a scrollport at `scrollTop` / `viewHeight` like
 * `scrollIntoView({ block: 'nearest' })` (CSSOM View "nearest" rule), or
 * null when 'nearest' leaves the scroll position as it is.
 */
export function nearestScrollTop(top: number, bottom: number, scrollTop: number, viewHeight: number): number | null {
  const viewBottom = scrollTop + viewHeight;
  const taller = bottom - top > viewHeight;
  // Box covers the whole scrollport, or is fully inside it: no scroll.
  if ((top <= scrollTop && bottom >= viewBottom) || (top >= scrollTop && bottom <= viewBottom)) return null;
  // Align the top edge.
  if ((top < scrollTop && !taller) || (bottom > viewBottom && taller)) return top;
  // Align the bottom edge.
  return bottom - viewHeight;
}

/**
 * Keeps `viewport` in sync with the scroll position and size of `container`.
 * `totalUnits` is the layout height of the root list `menu`; their ratio gives
 * the size of a unit in pixels.
 */
export function useTreeViewport(
  container: Ref<HTMLElement | null | undefined>,
  menu: Ref<HTMLElement | null | undefined>,
  totalUnits: () => number,
  viewport: ShallowRef<TreeViewport>,
) {
  let observer: ResizeObserver | null = null;
  let scrollEl: HTMLElement | null = null;
  /** Geometry of the last measurement (null = not measured / hidden). */
  let geometry: TreeScrollGeometry | null = null;
  /** Pending overscan after a jump (0 = none) and the jump's scroll position. */
  let overscanTimer: ReturnType<typeof setTimeout> | 0 = 0;
  let jumpScrollTop = -1;

  /** Drops a pending post-jump overscan. */
  function cancelOverscan() {
    if (overscanTimer) clearTimeout(overscanTimer);
    overscanTimer = 0;
    jumpScrollTop = -1;
  }

  /** Sets `viewport` to the range around `top` (units of the list scrolled past). */
  function applyViewport(top: number, unit: number, clientHeight: number) {
    const overscan = OVERSCAN_PX / unit;
    const next = { top: top - overscan, bottom: top + clientHeight / unit + overscan };
    const cur = viewport.value;
    if (cur.top !== next.top || cur.bottom !== next.bottom) viewport.value = next;
  }

  /** Measures the visible range and updates `viewport` when it changed. */
  function measure() {
    const el = container.value;
    const list = menu.value;
    // Hidden (other tab) or not rendered: keep the last range.
    if (!el || !list || el.clientHeight === 0) {
      geometry = null;
      cancelOverscan();
      return;
    }
    // The scroll event of our own jump: the exact window stays until the overscan follows.
    if (overscanTimer && el.scrollTop === jumpScrollTop && geometry && el.clientHeight === geometry.clientHeight) return;
    cancelOverscan();
    const listBox = list.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    const total = totalUnits();
    const unit = total > 0 && listBox.height > 0 ? listBox.height / total : fallbackUnitPx();
    const top = (box.top + el.clientTop - listBox.top) / unit;
    const scrollTop = el.scrollTop;
    // Root list top in the scrolled content: its top in the scrollport plus the scroll position.
    geometry = { unit, listOffset: scrollTop - top * unit, scrollTop, clientHeight: el.clientHeight };
    applyViewport(top, unit, el.clientHeight);
  }

  /**
   * Scrolls the layout boxes `[top, top + height)` (units, root-list
   * relative) into view one after the other with 'nearest' semantics, as
   * consecutive `scrollIntoView({ block: 'nearest' })` calls on their rows
   * would, but computed from the layout: one scroll-position write, no row
   * mounted or measured. The viewport is updated at once, so the rows of the
   * new position render in this flush. Returns false when there is no
   * measured geometry (hidden / not laid out): the caller then has to scroll
   * the row elements itself.
   */
  function scrollUnitsIntoView(boxes: readonly { top: number; height: number }[]): boolean {
    const el = container.value;
    const cached = geometry;
    if (!el || !cached) return false;
    // The current position (a programmatic scroll may not have reported yet).
    const start = el.scrollTop;
    const max = Math.max(0, el.scrollHeight - cached.clientHeight);
    let pos = start;
    for (const box of boxes) {
      const topPx = cached.listOffset + box.top * cached.unit;
      const target = nearestScrollTop(topPx, topPx + box.height * cached.unit, pos, cached.clientHeight);
      // The browser clamps every scroll to the scrollable range.
      if (target !== null) pos = Math.min(max, Math.max(0, target));
    }
    if (pos === start) return true;
    el.scrollTop = pos;
    // The browser rounds the position; use what it applied.
    const g = { ...cached, scrollTop: el.scrollTop };
    geometry = g;
    const top = (g.scrollTop - g.listOffset) / g.unit;
    const cur = viewport.value;
    const visibleBottom = top + g.clientHeight / g.unit;
    if (top >= cur.top && visibleBottom <= cur.bottom) {
      // Still inside the mounted range (a short scroll): as a user scroll.
      cancelOverscan();
      applyViewport(top, g.unit, g.clientHeight);
      return true;
    }
    // A jump: mount just the visible rows now, the overscan after the jumps settle.
    viewport.value = { top, bottom: visibleBottom, exact: true };
    if (overscanTimer) clearTimeout(overscanTimer);
    jumpScrollTop = g.scrollTop;
    overscanTimer = setTimeout(() => {
      overscanTimer = 0;
      jumpScrollTop = -1;
      measure();
    }, JUMP_OVERSCAN_DELAY_MS);
    return true;
  }

  function detach() {
    cancelOverscan();
    observer?.disconnect();
    observer = null;
    scrollEl?.removeEventListener('scroll', measure);
    scrollEl = null;
  }

  watch([container, menu], ([el, list]) => {
    detach();
    if (!el) return;
    scrollEl = el;
    el.addEventListener('scroll', measure, { passive: true });
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(measure);
      observer.observe(el);
      if (list) observer.observe(list);
    }
    measure();
  }, { immediate: true, flush: 'post' });

  onBeforeUnmount(detach);

  return { measure, scrollUnitsIntoView };
}

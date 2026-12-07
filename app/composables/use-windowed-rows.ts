// ── useWindowedRows ───────────────────────────────────────────────────────
//
// Windowing for long uniform-height tables: only the rows in and around the
// visible area are rendered; spacer rows stand in for the rest so the total
// height and every row position stay exactly as in the full table. The row
// pitch is measured from the rendered rows (never hard-coded). The window is
// updated synchronously from the scroll event and re-rendered before the
// next paint, so scrolling shows no blank rows.

import { onBeforeUnmount, onMounted, shallowRef, watch } from 'vue';
import { computeRowWindow, pitchFromTops, spacerHeight } from '~/utils/table/row-window';

/** Rows rendered before the pitch is known (first render only). */
const INITIAL_ROWS = 48;
/** Minimum overscan in px above and below the visible area. */
const MIN_OVERSCAN_PX = 600;

/** Options of `useWindowedRows`. */
export interface WindowedRowsOptions {
  /** Number of rows of the full table. */
  count: () => number;
  /** Scroll container (`window` for page scrolling); null until mounted. */
  scroller: () => HTMLElement | Window | null;
  /** Element whose top edge is the top edge of row 0 (the `<tbody>`). */
  body: () => HTMLElement | null;
  /** Rendered data rows, in order (used to measure the pitch). */
  rows: () => HTMLElement[];
}

/** Reactive window state + spacer heights for the template. */
export function useWindowedRows(options: WindowedRowsOptions) {
  const start = shallowRef(0);
  const end = shallowRef(Math.min(options.count(), INITIAL_ROWS));
  const pitch = shallowRef(0);
  const borderWidth = shallowRef(0);

  /** Visible area of the scroller in viewport coordinates. */
  function viewport(scroller: HTMLElement | Window): { top: number; bottom: number } {
    if (scroller instanceof Window) return { top: 0, bottom: scroller.innerHeight };
    const rect = scroller.getBoundingClientRect();
    return { top: rect.top, bottom: rect.top + scroller.clientHeight };
  }

  /** Recomputes the row range from the current scroll position. */
  function update(): void {
    const count = options.count();
    const scroller = options.scroller();
    const body = options.body();
    if (!pitch.value || !scroller || !body) {
      start.value = 0;
      end.value = Math.min(count, Math.max(end.value - start.value, INITIAL_ROWS));
      return;
    }
    const view = viewport(scroller);
    const rowsTop = body.getBoundingClientRect().top;
    const next = computeRowWindow({
      count,
      pitch: pitch.value,
      viewTop: view.top - rowsTop,
      viewBottom: view.bottom - rowsTop,
      overscan: Math.max(MIN_OVERSCAN_PX, view.bottom - view.top),
    });
    start.value = next.start;
    end.value = next.end;
  }

  /** Measures pitch and border width from the rendered rows. */
  function measure(): void {
    const rows = options.rows();
    if (rows.length < 2) return;
    const tops = rows.map((r) => r.getBoundingClientRect().top);
    const p = pitchFromTops(tops);
    // Rows carry one horizontal border (top or bottom) that the spacers copy.
    const style = getComputedStyle(rows[0]!);
    const b = (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.borderBottomWidth) || 0);
    if (p > 0 && (p !== pitch.value || b !== borderWidth.value)) {
      pitch.value = p;
      borderWidth.value = b;
      update();
    }
  }

  /** Height of the spacer row above the rendered rows. */
  const topSpacer = () => spacerHeight(start.value, pitch.value, borderWidth.value);
  /** Height of the spacer row below the rendered rows. */
  const bottomSpacer = () => spacerHeight(options.count() - end.value, pitch.value, borderWidth.value);

  let boundScroller: HTMLElement | Window | null = null;
  let resizeObserver: ResizeObserver | null = null;

  /** Attaches scroll/resize listeners to the current scroller. */
  function bind(): void {
    const scroller = options.scroller();
    if (scroller === boundScroller) return;
    unbind();
    boundScroller = scroller;
    if (!scroller) return;
    scroller.addEventListener('scroll', update, { passive: true });
    if (scroller instanceof Window) {
      scroller.addEventListener('resize', update, { passive: true });
    } else if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => { measure(); update(); });
      resizeObserver.observe(scroller);
    }
  }

  /** Detaches all listeners. */
  function unbind(): void {
    if (!boundScroller) return;
    boundScroller.removeEventListener('scroll', update);
    if (boundScroller instanceof Window) boundScroller.removeEventListener('resize', update);
    resizeObserver?.disconnect();
    resizeObserver = null;
    boundScroller = null;
  }

  // Row count changes (fixtures added/removed, filter typed) → new range.
  watch(options.count, () => update());

  // After every DOM patch: (re)bind the scroller and re-measure the pitch
  // (runs before paint, so a corrected window never flashes).
  watch([start, end, options.count], () => { bind(); measure(); }, { flush: 'post' });

  onMounted(() => { bind(); measure(); update(); });
  onBeforeUnmount(unbind);

  return { start, end, pitch, topSpacer, bottomSpacer, update, measure };
}

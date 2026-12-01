/**
 * Tracks which part of the fixture sidebar's scene tree is in (or near) the
 * viewport of its scroll container, in layout units relative to the top of
 * the root list (see `fixture-sidebar-layout.ts`).
 *
 * Updated synchronously from `scroll` events and from a `ResizeObserver` on
 * the container and the root list, so the rows of a new scroll position are
 * rendered before the frame is painted.
 */
import { onBeforeUnmount, watch, type Ref, type ShallowRef } from 'vue';
import type { TreeViewport } from './fixture-sidebar-layout';

/** Extra range mounted above and below the visible part (px). */
export const OVERSCAN_PX = 600;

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

  /** Measures the visible range and updates `viewport` when it changed. */
  function measure() {
    const el = container.value;
    const list = menu.value;
    // Hidden (other tab) or not rendered: keep the last range.
    if (!el || !list || el.clientHeight === 0) return;
    const listBox = list.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    const total = totalUnits();
    const unit = total > 0 && listBox.height > 0 ? listBox.height / total : fallbackUnitPx();
    const top = (box.top + el.clientTop - listBox.top) / unit;
    const overscan = OVERSCAN_PX / unit;
    const next = { top: top - overscan, bottom: top + el.clientHeight / unit + overscan };
    const cur = viewport.value;
    if (cur.top !== next.top || cur.bottom !== next.bottom) viewport.value = next;
  }

  function detach() {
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

  return { measure };
}

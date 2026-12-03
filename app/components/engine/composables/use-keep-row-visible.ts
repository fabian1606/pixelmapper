import { onBeforeUnmount, watch, type Ref } from 'vue';

/** Attribute that tree rows carry so the anchor row can be found in the DOM. */
export const SCENE_ROW_ATTR = 'data-scene-node-id';

/**
 * Keeps the anchor row of a scroll container visible when the container
 * shrinks — e.g. the fixture sidebar's selection section expands below the
 * scene tree after a click and would otherwise cover the clicked row.
 *
 * Only reacts to shrinking, and only if the row was fully visible before, so
 * rows the user deliberately scrolled away are left alone. During an
 * animated resize this runs every frame, which reads as the list being
 * pushed up together with the panel.
 */
export function useKeepRowVisible(
  container: Ref<HTMLElement | null | undefined>,
  /** Element to keep visible (usually the last clicked / selected row). */
  getAnchor: (container: HTMLElement) => HTMLElement | null,
) {
  let lastHeight = 0;
  let observer: ResizeObserver | null = null;

  function onResize(el: HTMLElement) {
    const height = el.clientHeight;
    const previous = lastHeight;
    lastHeight = height;
    if (previous === 0 || height >= previous) return;

    const row = getAnchor(el);
    if (!row) return;
    const box = el.getBoundingClientRect();
    const r = row.getBoundingClientRect();
    // Visible in the old (taller) viewport, but cut off at the new bottom edge?
    const wasVisible = r.top >= box.top && r.bottom <= box.top + previous + 1;
    if (!wasVisible || r.bottom <= box.top + height) return;
    el.scrollTop += r.bottom - (box.top + height);
  }

  watch(container, (el) => {
    observer?.disconnect();
    observer = null;
    if (!el || typeof ResizeObserver === 'undefined') return;
    lastHeight = el.clientHeight;
    observer = new ResizeObserver(() => onResize(el));
    observer.observe(el);
  }, { immediate: true, flush: 'post' });

  onBeforeUnmount(() => observer?.disconnect());
}

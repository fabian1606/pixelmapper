import { onBeforeUnmount, watch, type Ref } from 'vue';

/** Height of the edge zone (px) in which auto-scroll starts. */
const EDGE_PX = 48;
/** Scroll speed (px per frame) with the pointer exactly at the container edge. */
const SPEED_AT_EDGE = 10;
/** Upper bound (px per frame) when the pointer is dragged far past the edge. */
const MAX_SPEED = 40;

/**
 * Scroll speed for a pointer `depth` px into the edge zone (0 = zone start,
 * EDGE_PX = container edge, more = past the edge): slow when entering, faster
 * the further the pointer goes.
 */
export function autoScrollSpeed(depth: number): number {
  if (depth <= 0) return 0;
  const t = depth / EDGE_PX;
  return Math.min(MAX_SPEED, SPEED_AT_EDGE * t * t);
}

/**
 * Auto-scrolls a container while an HTML5 drag is active and the pointer is
 * near (or beyond) its top/bottom edge — so a node can be dragged from the
 * bottom of a long scene tree to the top.
 *
 * The pointer is tracked with a document-level `dragover` listener, because
 * past the edge it is over other elements (header, selection section).
 */
export function useDragAutoscroll(
  container: Ref<HTMLElement | null | undefined>,
  active: Ref<boolean>,
) {
  let pointer: { x: number; y: number } | null = null;
  let frame = 0;

  function onDocumentDragOver(e: DragEvent) {
    pointer = { x: e.clientX, y: e.clientY };
  }

  function tick() {
    frame = requestAnimationFrame(tick);
    const el = container.value;
    if (!el || !pointer) return;
    const box = el.getBoundingClientRect();
    // Only while the pointer is in the container's column (not over the canvas).
    if (pointer.x < box.left || pointer.x > box.right) return;
    const up = autoScrollSpeed(box.top + EDGE_PX - pointer.y);
    const down = autoScrollSpeed(pointer.y - (box.bottom - EDGE_PX));
    if (up > 0) el.scrollTop -= up;
    else if (down > 0) el.scrollTop += down;
  }

  function start() {
    document.addEventListener('dragover', onDocumentDragOver, { capture: true, passive: true });
    frame = requestAnimationFrame(tick);
  }

  function stop() {
    document.removeEventListener('dragover', onDocumentDragOver, { capture: true });
    cancelAnimationFrame(frame);
    frame = 0;
    pointer = null;
  }

  watch(active, isActive => (isActive ? start() : stop()));
  onBeforeUnmount(stop);
}

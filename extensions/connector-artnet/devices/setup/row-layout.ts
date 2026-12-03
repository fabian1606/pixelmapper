/**
 * Row layout of new placeholder fixtures (Place step): side by side, left
 * to right, below the fixtures already on the canvas (left-aligned with
 * them). Rows wrap at the width of the existing scene; on an empty canvas
 * after `MAX_PER_ROW` fixtures, the block centred in the canvas. Positions
 * and sizes are normalized world space (0–1, `FixtureView`); spacing is
 * relative to the fixtures' own size. Pure.
 */
import type { Vec2 } from '@pixelmapper/extension-api';

/** A fixture's centre and size (normalized world space). */
export interface Footprint2D {
  position: Vec2;
  size: Vec2;
}

/** Gap between neighbours, as a share of the fixture's width. */
const GAP_RATIO = 0.25;
/** Gap between rows (and to the existing scene), as a share of the row height. */
const ROW_GAP_RATIO = 0.75;
/** Fixtures per row on an empty canvas. */
const MAX_PER_ROW = 10;
/** Centre of the canvas (normalized). */
const CANVAS_CENTRE = 0.5;

/** Bounding box of `items`, null when empty. */
function bounds(items: readonly Footprint2D[]): { minX: number; maxX: number; maxY: number } | null {
  if (!items.length) return null;
  let minX = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const f of items) {
    minX = Math.min(minX, f.position.x - f.size.x / 2);
    maxX = Math.max(maxX, f.position.x + f.size.x / 2);
    maxY = Math.max(maxY, f.position.y + f.size.y / 2);
  }
  return { minX, maxX, maxY };
}

/** Centres for fixtures of `sizes`, in rows below `existing` (or centred on an empty canvas). */
export function rowPositions(existing: readonly Footprint2D[], sizes: readonly Vec2[]): Vec2[] {
  if (!sizes.length) return [];
  const widest = Math.max(...sizes.map(s => s.x));
  const tallest = Math.max(...sizes.map(s => s.y));
  const box = bounds(existing);
  // Empty canvas: a block of up to MAX_PER_ROW per row, centred.
  const perRow = Math.min(sizes.length, MAX_PER_ROW);
  const blockWidth = perRow * widest * (1 + GAP_RATIO) - widest * GAP_RATIO;
  const blockHeight = Math.ceil(sizes.length / MAX_PER_ROW) * tallest * (1 + ROW_GAP_RATIO) - tallest * ROW_GAP_RATIO;
  const left = box ? box.minX : CANVAS_CENTRE - blockWidth / 2;
  // Wrap at the scene's width, but always fit at least one fixture.
  const rowWidth = box ? Math.max(box.maxX - box.minX, widest) : blockWidth;
  let top = box ? box.maxY + tallest * ROW_GAP_RATIO : CANVAS_CENTRE - blockHeight / 2;
  let x = left;
  let rowHeight = 0;
  return sizes.map((size) => {
    // Wrap when this fixture would cross the row's end (never leave a row empty).
    if (x > left && x + size.x > left + rowWidth + 1e-9) {
      top += rowHeight * (1 + ROW_GAP_RATIO);
      x = left;
      rowHeight = 0;
    }
    const centre = { x: x + size.x / 2, y: top + size.y / 2 };
    x += size.x * (1 + GAP_RATIO);
    rowHeight = Math.max(rowHeight, size.y);
    return centre;
  });
}

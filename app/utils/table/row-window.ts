// ── Row window math for windowed tables ───────────────────────────────────
//
// Pure helpers behind `useWindowedRows`: which row range to render for a
// scroll position, how tall the spacer rows replacing the skipped rows must
// be, and how to derive the row pitch from rendered rows.

/** Inputs of `computeRowWindow` (all lengths in CSS px). */
export interface RowWindowInput {
  /** Number of rows in the full table. */
  count: number;
  /** Distance between the tops of two consecutive rows. */
  pitch: number;
  /** Top of the visible area, relative to the top of row 0. */
  viewTop: number;
  /** Bottom of the visible area, relative to the top of row 0. */
  viewBottom: number;
  /** Extra px rendered above and below the visible area. */
  overscan: number;
}

/** Half-open row range `[start, end)`. */
export interface RowWindow {
  start: number;
  end: number;
}

/** Row range covering the visible area plus overscan, clamped to the table. */
export function computeRowWindow(input: RowWindowInput): RowWindow {
  const { count, pitch, viewTop, viewBottom, overscan } = input;
  if (count <= 0) return { start: 0, end: 0 };
  if (!(pitch > 0)) return { start: 0, end: count };
  const start = Math.floor((viewTop - overscan) / pitch);
  const end = Math.ceil((viewBottom + overscan) / pitch);
  const s = Math.min(Math.max(start, 0), count);
  const e = Math.min(Math.max(end, s), count);
  // Keep at least one row when the view is off the table (avoids an empty
  // body whose spacer alone would have to carry all borders).
  if (s === e) return s >= count ? { start: count - 1, end: count } : { start: s, end: s + 1 };
  return { start: s, end: e };
}

/**
 * Content height of a spacer row replacing `rows` skipped rows.
 *
 * Rows carry one collapsed horizontal border (bottom in PatchTable, top on
 * the share page): `rows` rows occupy `rows * pitch`, and the spacer row
 * carries the same border as the rows it replaces (a `:last-child` rule
 * drops it exactly as for the last real row), so its content is one border
 * width shorter.
 */
export function spacerHeight(rows: number, pitch: number, borderWidth: number): number {
  if (rows <= 0) return 0;
  return Math.max(0, rows * pitch - borderWidth);
}

/**
 * Row pitch from the tops of consecutive rendered rows: the most frequent
 * difference (rounded to 1/64 px, the layout unit), so a single row of a
 * different height does not skew the result. Returns 0 for < 2 rows.
 */
export function pitchFromTops(tops: readonly number[]): number {
  if (tops.length < 2) return 0;
  const counts = new Map<number, number>();
  let bestValue = 0;
  let bestCount = 0;
  for (let i = 1; i < tops.length; i++) {
    const d = Math.round((tops[i]! - tops[i - 1]!) * 64) / 64;
    const c = (counts.get(d) ?? 0) + 1;
    counts.set(d, c);
    if (c > bestCount) { bestCount = c; bestValue = d; }
  }
  return bestValue;
}

/**
 * Timeline rows of motion segments and textures (design rule 24, 26).
 *
 * Elements in different rows run at the same time; elements in one row
 * never overlap. Rows are stored on the elements (`row`) and compacted so
 * empty rows disappear ("Leere Zeilen verschwinden"). Pure helpers shared by
 * the timeline layout and the edit operations.
 */

/** Anything placed on a timeline row (motion segment or texture). */
export interface RowElement {
  id: string;
  start: number;
  end: number;
  row: number;
}

/** Tolerance for comparing progress positions (shared boundaries, touching edges). */
export const PROGRESS_EPS = 1e-6;

/** True when the half-open windows `a` and `b` overlap (touching edges do not count). */
export function spansOverlap(a: { start: number; end: number }, b: { start: number; end: number }): boolean {
  return a.start < b.end - PROGRESS_EPS && b.start < a.end - PROGRESS_EPS;
}

/** Valid row index (non-negative integer; anything else counts as row 0). */
export function rowOf(el: { row?: number }): number {
  const r = el.row;
  return typeof r === 'number' && Number.isFinite(r) && r > 0 ? Math.floor(r) : 0;
}

/**
 * Map from stored row to display row: used rows sorted and numbered
 * 0, 1, 2, … (empty rows disappear).
 */
export function compactRowMap(items: readonly { row?: number }[]): Map<number, number> {
  const used = [...new Set(items.map(rowOf))].sort((a, b) => a - b);
  return new Map(used.map((r, i) => [r, i] as const));
}

/** Copies of the items with compacted rows; unchanged items keep their identity. */
export function compactRows<T extends RowElement>(items: readonly T[]): T[] {
  const map = compactRowMap(items);
  return items.map((it) => {
    const row = map.get(rowOf(it)) ?? 0;
    return it.row === row ? it : { ...it, row };
  });
}

/** True when `span` fits into `row` without overlapping another element (`ignoreId` skipped). */
export function rowIsFree(
  items: readonly RowElement[],
  row: number,
  span: { start: number; end: number },
  ignoreId?: string,
): boolean {
  return !items.some(it => it.id !== ignoreId && rowOf(it) === row && spansOverlap(it, span));
}

/**
 * First row ≥ 0 where `span` fits, preferring `preferred` when it is free;
 * a new row after the last one when none is free.
 */
export function freeRow(
  items: readonly RowElement[],
  span: { start: number; end: number },
  ignoreId?: string,
  preferred?: number,
): number {
  if (preferred !== undefined && preferred >= 0 && rowIsFree(items, preferred, span, ignoreId)) return preferred;
  const rows = [...new Set(items.filter(it => it.id !== ignoreId).map(rowOf))].sort((a, b) => a - b);
  for (const r of rows) if (rowIsFree(items, r, span, ignoreId)) return r;
  return rows.length > 0 ? rows[rows.length - 1]! + 1 : 0;
}

/** Number of display rows (after compaction). */
export function rowCount(items: readonly { row?: number }[]): number {
  return compactRowMap(items).size;
}

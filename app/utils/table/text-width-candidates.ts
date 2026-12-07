// ── Widest-text candidates for auto-layout table columns ──────────────────
//
// A windowed (virtualised) `table-layout: auto` table only has a few rows in
// the DOM, but its column widths must still be those of the full table. With
// `white-space: nowrap` a column's width depends only on its widest cell, so
// the table keeps a few invisible zero-height "width rows" holding, per
// column, the texts that may be the widest. This module picks those texts
// without measuring every value exactly:
//
// 1. every value gets a cheap estimate (sum of per-character advances plus
//    per-pair kerning, see `createCanvasTextMeasurer`),
// 2. values whose estimate is within `margin` px of the best estimate are
//    measured exactly (cached by the measurer),
// 3. the values within `tolerance` px of the widest exact width are returned;
//    the browser then lays them all out and the real maximum wins.

/** Text width oracle for one font (see `canvas-text-measurer.ts`). */
export interface TextMeasurer {
  /** Cheap width estimate in px (may deviate from `exact` by a little). */
  estimate(text: string): number;
  /** Exact shaped width in px, as the browser lays out the text. */
  exact(text: string): number;
}

/** Tuning knobs of `selectWidestTexts`. */
export interface WidestTextOptions {
  /** Max px an estimate may undershoot the exact width (default 3). */
  margin?: number;
  /** Values within this many px of the exact maximum are kept (default 1). */
  tolerance?: number;
  /** Upper bound of exact measurements per call (default 256). */
  maxExact?: number;
  /** Upper bound of returned texts (default 6). */
  maxResult?: number;
}

const DEFAULT_MARGIN = 3;
const DEFAULT_TOLERANCE = 1;
const DEFAULT_MAX_EXACT = 256;
const DEFAULT_MAX_RESULT = 6;

/**
 * Normalises a cell text the way `white-space: nowrap` renders it:
 * whitespace runs collapse to one space, leading/trailing space vanishes.
 */
export function normalizeCellText(text: string): string {
  return /\s/.test(text) ? text.replace(/\s+/g, ' ').trim() : text;
}

/** Incremental form of `selectWidestTexts`: `add` every value, then `result`. */
export interface WidestTextCollector {
  add(text: string): void;
  result(): string[];
}

/** Creates a collector for the widest texts in the measurer's font. */
export function createWidestTextCollector(
  measurer: TextMeasurer,
  options: WidestTextOptions = {},
): WidestTextCollector {
  const margin = options.margin ?? DEFAULT_MARGIN;
  const tolerance = options.tolerance ?? DEFAULT_TOLERANCE;
  const maxExact = options.maxExact ?? DEFAULT_MAX_EXACT;
  const maxResult = options.maxResult ?? DEFAULT_MAX_RESULT;

  // Pass 1 (`add`): estimates. Distinct candidates are kept while they stay
  // within `margin` of the running best. When there are too many they are
  // cut down to the `maxExact` best estimates (amortised O(n log maxExact);
  // among many near-equal estimates, e.g. tabular digits, the first seen
  // are kept).
  let best = -Infinity;
  // Once `maxExact` candidates are kept, values not above the weakest kept
  // estimate can never make it in again.
  let floor = -Infinity;
  let candidates = new Map<string, number>();
  const byEstimateDesc = (a: [string, number], b: [string, number]) => b[1] - a[1];

  /** Keeps the `maxExact` best candidates within the margin. */
  function prune(): void {
    const kept = [...candidates].filter((c) => c[1] >= best - margin).sort(byEstimateDesc);
    if (kept.length >= maxExact) {
      kept.length = maxExact;
      floor = kept[maxExact - 1]![1];
    }
    candidates = new Map(kept);
  }

  function add(text: string): void {
    const est = measurer.estimate(text);
    if (est < best - margin || est <= floor) return;
    if (est > best) best = est;
    if (candidates.has(text)) return;
    candidates.set(text, est);
    if (candidates.size > 4 * maxExact) prune();
  }

  function result(): string[] {
    if (candidates.size === 0) return [];
    prune();
    // Pass 2: exact widths of the surviving candidates (cached by the
    // measurer). Pass 3: everything within `tolerance` of the maximum.
    const finalists = [...candidates.keys()]
      .map((text) => ({ text, width: measurer.exact(text) }))
      .sort((a, b) => b.width - a.width);
    const top = finalists[0]!.width;
    const out: string[] = [];
    for (const f of finalists) {
      if (f.width < top - tolerance || out.length >= maxResult) break;
      out.push(f.text);
    }
    return out;
  }

  return { add, result };
}

/**
 * Returns the (distinct) texts that may be the widest of `values` in the
 * measurer's font, widest first. Empty input → empty array.
 */
export function selectWidestTexts(
  values: Iterable<string>,
  measurer: TextMeasurer,
  options: WidestTextOptions = {},
): string[] {
  const collector = createWidestTextCollector(measurer, options);
  for (const v of values) collector.add(v);
  return collector.result();
}

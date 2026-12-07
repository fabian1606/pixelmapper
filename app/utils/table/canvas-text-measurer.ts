// ── Canvas text measurer ──────────────────────────────────────────────────
//
// `TextMeasurer` backed by a 2D canvas context in the computed font of a
// table cell. `estimate` sums cached per-character advances and per-pair
// kerning corrections (O(length) map lookups, no shaping), `exact` shapes the
// whole string once and caches the result. Measurers are shared per font so
// caches survive re-renders and remounts.

import type { TextMeasurer } from './text-width-candidates';
import { normalizeCellText } from './text-width-candidates';

/** Characters at/after this code unit are shaped exactly, never estimated. */
const COMPLEX_SCRIPT_START = 0x0300;
/** Exact-width cache entries kept per font before the cache is reset. */
const EXACT_CACHE_LIMIT = 50_000;
/** Estimate cache entries kept per font before the cache is reset. */
const ESTIMATE_CACHE_LIMIT = 1_000_000;

/** Canvas context factory, injectable for tests. */
export type MeasureContextFactory = () => Pick<CanvasRenderingContext2D, 'measureText' | 'font'> | null;

/** Default factory: an offscreen 2D canvas context. */
function defaultContextFactory() {
  if (typeof document === 'undefined') return null;
  return document.createElement('canvas').getContext('2d');
}

/**
 * Builds the canvas `font` string of an element's computed style (the
 * `font` shorthand is not reliably serialised by every engine).
 */
export function canvasFontOf(el: Element): string {
  const cs = getComputedStyle(el);
  return [cs.fontStyle, cs.fontVariantCaps === 'normal' ? '' : cs.fontVariantCaps,
    cs.fontWeight, cs.fontStretch === '100%' || cs.fontStretch === 'normal' ? '' : cs.fontStretch,
    cs.fontSize, cs.fontFamily].filter(Boolean).join(' ');
}

/** Creates a measurer for one canvas font string. */
export function createCanvasTextMeasurer(
  font: string,
  contextFactory: MeasureContextFactory = defaultContextFactory,
): TextMeasurer {
  const ctx = contextFactory();
  if (ctx) ctx.font = font;
  const width = (s: string) => (ctx ? ctx.measureText(s).width : s.length);
  // Advances of code units < COMPLEX_SCRIPT_START (NaN = not measured yet),
  // kerning of ASCII pairs in a flat table, other pairs in a map.
  const advance = new Float64Array(COMPLEX_SCRIPT_START).fill(NaN);
  const asciiKern = new Float64Array(128 * 128).fill(NaN);
  const kern = new Map<number, number>();
  let exactCache = new Map<string, number>();
  let estimateCache = new Map<string, number>();

  /** Advance of a single UTF-16 code unit (cached). */
  function adv(code: number): number {
    let w = advance[code]!;
    if (w !== w) { // NaN → measure
      w = width(String.fromCharCode(code));
      advance[code] = w;
    }
    return w;
  }

  /** Kerning correction of an adjacent pair (cached, usually 0). */
  function pair(a: number, b: number): number {
    if (a < 128 && b < 128) {
      const i = a * 128 + b;
      let k = asciiKern[i]!;
      if (k !== k) {
        k = width(String.fromCharCode(a, b)) - adv(a) - adv(b);
        asciiKern[i] = k;
      }
      return k;
    }
    const key = a * 65536 + b;
    let k = kern.get(key);
    if (k === undefined) {
      k = width(String.fromCharCode(a, b)) - adv(a) - adv(b);
      kern.set(key, k);
    }
    return k;
  }

  /** Exact shaped width of the rendered (whitespace-collapsed) text. */
  function exact(text: string): number {
    let w = exactCache.get(text);
    if (w === undefined) {
      if (exactCache.size >= EXACT_CACHE_LIMIT) exactCache = new Map();
      w = width(normalizeCellText(text));
      exactCache.set(text, w);
    }
    return w;
  }

  /** Cached `computeEstimate` (bounded; reset when full). */
  function estimate(text: string): number {
    let w = estimateCache.get(text);
    if (w === undefined) {
      if (estimateCache.size >= ESTIMATE_CACHE_LIMIT) estimateCache = new Map();
      w = computeEstimate(text);
      estimateCache.set(text, w);
    }
    return w;
  }

  /** Advance + pair-kerning sum; complex scripts fall back to `exact`. */
  function computeEstimate(text: string): number {
    let total = 0;
    let prev = -1;
    let space = true; // collapses leading and repeated whitespace
    for (let i = 0; i < text.length; i++) {
      let code = text.charCodeAt(i);
      if (code >= COMPLEX_SCRIPT_START) return exact(text);
      const isSpace = code === 32 || (code >= 9 && code <= 13);
      if (isSpace) {
        if (space) continue;
        space = true;
        code = 32;
      } else {
        space = false;
      }
      total += adv(code);
      if (prev >= 0) total += pair(prev, code);
      prev = code;
    }
    // A trailing collapsed space is not rendered.
    if (space && prev === 32) total -= adv(32) + pair(lastNonSpace(text), 32);
    return total;
  }

  return { estimate, exact };
}

/** Code unit of the last non-whitespace character (or -1). */
function lastNonSpace(text: string): number {
  for (let i = text.length - 1; i >= 0; i--) {
    const c = text.charCodeAt(i);
    if (!(c === 32 || (c >= 9 && c <= 13))) return c;
  }
  return -1;
}

const measurers = new Map<string, TextMeasurer>();

/** Shared measurer per font string (caches persist across components). */
export function canvasTextMeasurer(font: string): TextMeasurer {
  let m = measurers.get(font);
  if (!m) {
    m = createCanvasTextMeasurer(font);
    measurers.set(font, m);
  }
  return m;
}

/** Drops all shared measurers (e.g. after web fonts finished loading). */
export function resetCanvasTextMeasurers(): void {
  measurers.clear();
}

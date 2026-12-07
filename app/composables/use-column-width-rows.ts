// ── useColumnWidthRows ────────────────────────────────────────────────────
//
// Companion of `useWindowedRows` for `table-layout: auto` tables: computes
// the content of invisible zero-height "width rows" that hold, per column,
// the texts that may be the column's widest cell. Rendered with the same
// cell classes as the data rows, they make the browser size every column as
// if all rows were in the DOM. Fonts are read from the width-row cells
// themselves (`data-width-col="<key>"`) and refreshed when web fonts load.

import { computed, onBeforeUnmount, onMounted, shallowRef, watch } from 'vue';
import { canvasFontOf, canvasTextMeasurer, resetCanvasTextMeasurers } from '~/utils/table/canvas-text-measurer';
import type { TextMeasurer } from '~/utils/table/text-width-candidates';
import { createWidestTextCollector } from '~/utils/table/text-width-candidates';

/** Options of `useColumnWidthRows`. */
export interface ColumnWidthRowsOptions<K extends string> {
  /** Keys of the rendered columns, in display order. */
  columns: () => readonly K[];
  /** Source identity per column: its result is reused while unchanged. */
  source: (key: K) => unknown;
  /**
   * Calls `add` with every cell text of a column, exactly as rendered (or
   * with a subset that provably contains the widest; `measurer` helps).
   */
  collect: (key: K, add: (text: string) => void, measurer: TextMeasurer) => void;
  /** Element containing the width-row cells (the `<tbody>`). */
  body: () => HTMLElement | null;
  /** Whether the width rows are currently rendered (fonts re-read on change). */
  active: () => boolean;
}

/** Cached per-column result. */
interface ColumnEntry {
  source: unknown;
  font: string;
  texts: string[];
}

/** Width rows as `rows[r][key]` (empty string = empty cell). */
export function useColumnWidthRows<K extends string>(options: ColumnWidthRowsOptions<K>) {
  const fonts = shallowRef<Partial<Record<K, string>>>({});
  const cache = new Map<K, ColumnEntry>();

  /** Reads each column's canvas font from its width-row cell. */
  function readFonts(): void {
    const body = options.body();
    if (!body || !options.active()) return;
    const next: Partial<Record<K, string>> = {};
    let changed = false;
    for (const key of options.columns()) {
      const cell = body.querySelector(`[data-width-col="${key}"]`);
      const font = cell ? canvasFontOf(cell) : '';
      next[key] = font;
      if (font !== fonts.value[key]) changed = true;
    }
    if (changed) fonts.value = next;
  }

  /** Per column, the candidate widest texts. */
  const candidates = computed(() => {
    const result = {} as Record<K, string[]>;
    for (const key of options.columns()) {
      const source = options.source(key);
      const font = fonts.value[key];
      if (!font) { result[key] = []; continue; }
      const hit = cache.get(key);
      if (hit && hit.source === source && hit.font === font) {
        result[key] = hit.texts;
        continue;
      }
      const measurer = canvasTextMeasurer(font);
      const collector = createWidestTextCollector(measurer);
      options.collect(key, collector.add, measurer);
      const texts = collector.result();
      cache.set(key, { source, font, texts });
      result[key] = texts;
    }
    return result;
  });

  /** Width rows; always at least one so fonts can be read from its cells. */
  const rows = computed(() => {
    const cols = options.columns();
    let n = 1;
    for (const key of cols) n = Math.max(n, candidates.value[key].length);
    const out: Record<K, string>[] = [];
    for (let r = 0; r < n; r++) {
      const row = {} as Record<K, string>;
      for (const key of cols) row[key] = candidates.value[key][r] ?? '';
      out.push(row);
    }
    return out;
  });

  /** Web fonts finished loading → widths change: re-measure everything. */
  function onFontsLoaded(): void {
    resetCanvasTextMeasurers();
    cache.clear();
    fonts.value = {};
    readFonts();
  }

  // New/remounted width-row cells (column toggled, table re-shown).
  watch([options.columns, options.body, options.active], () => readFonts(), { flush: 'post' });

  onMounted(() => {
    readFonts();
    document.fonts?.addEventListener?.('loadingdone', onFontsLoaded);
  });
  onBeforeUnmount(() => document.fonts?.removeEventListener?.('loadingdone', onFontsLoaded));

  return { rows, candidates, readFonts };
}

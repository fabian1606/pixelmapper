// ── Channel row window ────────────────────────────────────────────────────
//
// Pure helpers of `FixturePropertiesSectionRows.vue`: when a section's
// channel list is windowed, which rows it renders and how tall the spacers
// replacing the others are.

/** Sections with more rows than this are windowed (smaller ones render all). */
export const ROW_WINDOW_MIN = 64;

/** Half-open row range `[start, end)`. */
export interface ChannelRowRange {
  start: number;
  end: number;
}

/**
 * Rendered rows: the scroll window `[start, end)` widened to include the
 * focused row (`focused` < 0: none), so a focused input is never unmounted.
 */
export function channelRowRange(start: number, end: number, focused: number): ChannelRowRange {
  if (focused < 0) return { start, end };
  return { start: Math.min(start, focused), end: Math.max(end, focused + 1) };
}

/**
 * Height of a spacer replacing `rows` rows of a list whose rows sit `pitch`
 * apart with `gap` px between them (`space-y`): the skipped rows span
 * `rows * pitch - gap`; the gap next to the spacer is kept by the list's
 * spacing rule itself.
 */
export function gapSpacerHeight(rows: number, pitch: number, gap: number): number {
  if (rows <= 0) return 0;
  return Math.max(0, rows * pitch - gap);
}

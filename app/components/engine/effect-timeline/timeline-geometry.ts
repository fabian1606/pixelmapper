/**
 * Geometry of the effect timeline overlay (approved T-A / B-B, plan §4.5).
 *
 * Placement: the overlay and the button live in the canvas area (`<main>` of
 * the project page) and are positioned relative to the floating properties
 * panel, whose classes are `absolute right-14 top-4 bottom-4 w-72` inside a
 * container at the right edge of `<main>` (FixturePropertiesSidebar.vue).
 * Both keep a 12 px gap to the panel's left edge.
 *
 * Group metrics follow the approved mockup: label column 110 px (fits
 * "Texture · 16 bars" in the app font), active rows
 * 26 px with a dashed "+" row, inactive groups 12 px high with a 16 px hit
 * area. Pure numbers and helpers, no Vue.
 */
import type { TimelineLayer } from '~/utils/effects/timeline-layout';
import type { TimeUnit } from '~/utils/effects/timing';
import { BEATS_PER_BAR } from '~/utils/effects/timeline-units';

// ── Placement (relative to <main>) ───────────────────────────────────────────

/** Panel's right inset: `right-14` (3.5rem). */
export const PANEL_RIGHT_PX = 56;
/** Panel width: `w-72` (18rem). */
export const PANEL_WIDTH_PX = 288;
/** Gap between the panel and the timeline / button. */
export const PANEL_GAP_PX = 12;
/** Right inset of the timeline and the button: 12 px left of the panel. */
export const TIMELINE_RIGHT_PX = PANEL_RIGHT_PX + PANEL_WIDTH_PX + PANEL_GAP_PX;
/** Left inset from the canvas' left edge (same as the floating panels' `*-4`). */
export const TIMELINE_LEFT_PX = 16;

// ── Body metrics ─────────────────────────────────────────────────────────────

/** Label column width (T-A). */
export const LABEL_WIDTH_PX = 110;
/** Ruler height. */
export const RULER_HEIGHT_PX = 22;
/** Vertical padding inside a group. */
export const GROUP_PAD_PX = 7;
/** Row height of the active group. */
export const ROW_HEIGHT_PX = 26;
/** Gap between rows of the active group. */
export const ROW_GAP_PX = 4;
/** Height of the dashed "+" row. */
export const PLUS_ROW_HEIGHT_PX = 18;
/** Bar height of an inactive (greyed) group. */
export const NARROW_HEIGHT_PX = 12;
/** Hit area height of an inactive group's bar. */
export const NARROW_HIT_PX = 16;
/** Right padding of the lane area (room for the last ruler tick). */
export const LANE_PAD_RIGHT_PX = 14;
/** Left padding of the lane area. */
export const LANE_PAD_LEFT_PX = 12;
/** Pointer travel before a press turns into a drag. */
export const DRAG_THRESHOLD_PX = 3;
/** Snap distance in px (converted into axis units by the lane width). */
export const SNAP_THRESHOLD_PX = 6;
/** Minimum px between two ruler ticks. */
export const RULER_MIN_TICK_PX = 8;

// ── Groups ───────────────────────────────────────────────────────────────────

/** Number of element rows a group draws (steps always one). */
export function groupRows(layer: Pick<TimelineLayer, 'layer' | 'rowCount'>): number {
  return Math.max(1, layer.rowCount);
}

/** Top of row `row` inside an active group (px from the group top). */
export function activeRowTop(row: number): number {
  return GROUP_PAD_PX + row * (ROW_HEIGHT_PX + ROW_GAP_PX);
}

/** Top of row `row` inside an inactive group (bars stacked with 2 px gaps). */
export function narrowRowTop(row: number): number {
  return GROUP_PAD_PX + row * (NARROW_HEIGHT_PX + 2);
}

/** Pixel height of a group: active = rows + "+" row, inactive = narrow bars. */
export function groupHeight(layer: Pick<TimelineLayer, 'layer' | 'rowCount' | 'active'>): number {
  const rows = groupRows(layer);
  if (layer.active) return activeRowTop(rows) + PLUS_ROW_HEIGHT_PX + GROUP_PAD_PX;
  return narrowRowTop(rows) - 2 + GROUP_PAD_PX;
}

/**
 * Display row under a y position inside an active group (px from the group
 * top). Rows beyond the last one map to `rowCount` (the "+" row = new row).
 */
export function rowAtY(y: number, rowCount: number): number {
  const r = Math.floor((y - GROUP_PAD_PX + ROW_GAP_PX / 2) / (ROW_HEIGHT_PX + ROW_GAP_PX));
  return Math.min(Math.max(0, r), Math.max(0, rowCount));
}

// ── Labels ───────────────────────────────────────────────────────────────────

/** Trims a number to at most two decimals ("1.5", "2", "0.25"). */
function trimNumber(value: number): string {
  return String(Math.round(value * 100) / 100);
}

/**
 * Length of a layer for the label column: bars in beat mode ("8 bars",
 * "1 bar", "1.5 bars"), seconds in time mode ("6.0 s").
 */
export function formatLayerLength(length: number, unit: TimeUnit): string {
  if (unit === 'time') return `${(Math.max(0, length) / 1000).toFixed(1)} s`;
  const bars = Math.max(0, length) / BEATS_PER_BAR;
  return `${trimNumber(bars)} ${Math.abs(bars - 1) < 1e-9 ? 'bar' : 'bars'}`;
}

/** Header position: "Bar 7.2" in beat mode, "4.4 s" in time mode. */
export function formatHeaderPosition(axis: number, unit: TimeUnit): string {
  if (unit === 'time') return `${(Math.max(0, axis) / 1000).toFixed(1)} s`;
  const beats = Number.isFinite(axis) && axis > 0 ? axis : 0;
  const whole = Math.floor(beats + 1e-9);
  return `Bar ${Math.floor(whole / BEATS_PER_BAR) + 1}.${(whole % BEATS_PER_BAR) + 1}`;
}

/** Display name of a layer ("Values" for the 'steps' key, preset-layers plan L10). */
export const LAYER_NAMES = { steps: 'Values', motion: 'Motion', texture: 'Texture' } as const;

/** Display name of a motion or texture kind. */
export const KIND_NAMES: Record<string, string> = {
  travel: 'Travel',
  expand: 'Expand',
  rotate: 'Rotate',
  pattern: 'Pattern',
  pulse: 'Pulse',
  noise: 'Noise',
  sparkle: 'Sparkle',
  // Stored kind id `strobe`, shown as Wave (texture package).
  strobe: 'Wave',
};

// ── Shapes ───────────────────────────────────────────────────────────────────

/**
 * CSS `clip-path` polygon of a box whose right edge is a zigzag cut
 * (mockup `zig`): teeth 4 px deep, about one tooth per 4 px of height.
 */
export function zigzagClipPath(height: number, depth = 4): string {
  const n = Math.max(2, Math.round(height / 4));
  const points = ['0 0', '100% 0'];
  for (let i = 1; i <= n; i++) {
    const x = i % 2 ? `calc(100% - ${depth}px)` : '100%';
    points.push(`${x} ${((i / n) * 100).toFixed(2)}%`);
  }
  points.push('0 100%');
  return `polygon(${points.join(', ')})`;
}

/**
 * SVG path (viewBox 0 0 100 100, `preserveAspectRatio="none"`) of a
 * texture's strength curve filled down to the baseline. An empty curve is
 * constant 1.
 */
export function strengthCurvePath(curve: readonly { pos: number; value: number }[]): string {
  const pts = curve.length > 0
    ? [...curve].sort((a, b) => a.pos - b.pos)
    : [{ pos: 0, value: 1 }, { pos: 1, value: 1 }];
  const first = pts[0]!;
  const last = pts[pts.length - 1]!;
  const full = [
    ...(first.pos > 0 ? [{ pos: 0, value: first.value }] : []),
    ...pts,
    ...(last.pos < 1 ? [{ pos: 1, value: last.value }] : []),
  ];
  const y = (v: number) => (100 - Math.min(1, Math.max(0, v)) * 90).toFixed(2);
  const line = full.map(p => `${(p.pos * 100).toFixed(2)},${y(p.value)}`).join(' L');
  return `M${line} L100,100 L0,100 Z`;
}

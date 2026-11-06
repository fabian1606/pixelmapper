/**
 * Visible window of the effect timeline (zoom + horizontal scroll).
 *
 * The lanes show the axis range `[start, start + span]` instead of always
 * `[0, total]`: zooming shrinks the span around an anchor (the pointer or
 * the window centre), scrolling moves the start. The window is stored as a
 * zoom factor + start so a changing axis length (a step-end drag, another
 * BPM) keeps the zoom level; `resolveView` clamps it to the current length.
 * Pure helpers, no Vue.
 */
import type { TimeUnit } from '~/utils/effects/timing';
import { rulerStep } from '~/utils/effects/timeline-units';
import { RULER_MIN_TICK_PX } from './timeline-geometry';

// ── Types ────────────────────────────────────────────────────────────────────

/** Stored zoom state: 1 = whole axis visible. */
export interface ViewState {
  zoom: number;
  /** Axis position at the left lane edge. */
  start: number;
}

/** Resolved visible window in axis units. */
export interface TimelineView {
  start: number;
  span: number;
}

// ── Constants ────────────────────────────────────────────────────────────────

/** Maximum zoom factor. */
export const MAX_ZOOM = 64;
/** Narrowest window: one beat / 250 ms, so a beat (or second) label stays in reach. */
const MIN_SPAN = { beat: 1, time: 250 } as const;
/** Factor of one zoom button press. */
export const ZOOM_STEP = 1.5;
/** Whole axis visible, scrolled to the start. */
export const FIT_VIEW: ViewState = { zoom: 1, start: 0 };

// ── Window ───────────────────────────────────────────────────────────────────

/** Highest zoom factor on an axis of length `total` in `unit` (≥ 1). */
export function maxZoom(total: number, unit: TimeUnit): number {
  return total > 0 ? Math.max(1, Math.min(MAX_ZOOM, total / MIN_SPAN[unit])) : 1;
}

/** Clamps a zoom factor to [1, limit]. */
function clampZoom(zoom: number, limit: number): number {
  return Number.isFinite(zoom) ? Math.min(limit, Math.max(1, zoom)) : 1;
}

/** Visible window of `state` on an axis of length `total` (zoom and start clamped into range). */
export function resolveView(state: ViewState, total: number, limit = MAX_ZOOM): TimelineView {
  if (!(total > 0)) return { start: 0, span: 1 };
  const span = total / clampZoom(state.zoom, limit);
  const start = Math.min(Math.max(0, state.start), total - span);
  return { start, span };
}

/**
 * Zooms by `factor` (> 1 = in) keeping the axis position `anchor` where it
 * is on screen; `limit` is the highest zoom (see `maxZoom`).
 */
export function zoomAt(state: ViewState, total: number, factor: number, anchor: number, limit = MAX_ZOOM): ViewState {
  const view = resolveView(state, total, limit);
  const zoom = clampZoom(total / view.span * factor, limit);
  const span = total / zoom;
  // Fraction of the window left of the anchor stays the same.
  const frac = view.span > 0 ? (anchor - view.start) / view.span : 0.5;
  return { zoom, start: resolveView({ zoom, start: anchor - frac * span }, total, limit).start };
}

/** Scrolls by `delta` axis units. */
export function panBy(state: ViewState, total: number, delta: number, limit = MAX_ZOOM): ViewState {
  const view = resolveView(state, total, limit);
  return { zoom: state.zoom, start: resolveView({ zoom: state.zoom, start: view.start + delta }, total, limit).start };
}

// ── Mapping ──────────────────────────────────────────────────────────────────

/** Axis position → percent of the lane width (may lie outside 0–100). */
export function axisPct(view: TimelineView, pos: number): number {
  return view.span > 0 ? ((pos - view.start) / view.span) * 100 : 0;
}

/** Whether a position lies inside the visible window. */
export function inView(view: TimelineView, pos: number): boolean {
  return pos >= view.start - 1e-9 && pos <= view.start + view.span + 1e-9;
}

/**
 * Ruler tick step of a window drawn `laneWidth` px wide. The snap grid uses
 * the same step, so the user snaps to the ticks they see (finer when zoomed in).
 */
export function viewTickStep(view: TimelineView, unit: TimeUnit, laneWidth: number): number {
  const minStep = laneWidth > 0 ? (RULER_MIN_TICK_PX * view.span) / laneWidth : 0;
  return rulerStep(unit, minStep);
}

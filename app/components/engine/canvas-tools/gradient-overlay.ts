/**
 * Step gradient on the canvas (approved UX: mix of O-B and O-C, plan §4.6),
 * pure part: a thin semi-transparent gradient ribbon along `from → to`, the
 * two line ends as round handles filled with their stop color, middle stops
 * as smaller colored dots on the line; the selected stop gets a yellow ring.
 *
 * A stop sitting exactly on a line end is shown by that end's handle (one
 * handle per point); dragging an end moves the line end, dragging a dot
 * moves the stop along the line.
 */
import { interpolateStops, stopCss } from '~/utils/effects/gradient';
import type { EditorSelection } from '~/utils/effects/editor-state';
import type { StepGradient, Vec2 } from '~/utils/effects/types';
import type { ScreenPoint } from './glyph-geometry';

/** Ribbon width (px): narrow enough not to hide the fixtures. */
export const RIBBON_PX = 6;
/** Ribbon opacity (semi-transparent). */
export const RIBBON_OPACITY = 0.6;
/** Radius of the end handles and the middle stop dots (px). */
export const END_HANDLE_R = 8;
export const STOP_DOT_R = 6;
/** Selected-stop ring color (primary yellow). */
export const SELECTED_RING = '#fac724';

/** Positions closer than this to 0 / 1 count as on the line end. */
const END_EPS = 1e-6;

/** One line end handle. */
export interface GradientEnd {
  end: 'from' | 'to';
  x: number;
  y: number;
  color: string;
  /** Stop on this end (selectable), or null when the outermost stop sits inside. */
  stopIndex: number | null;
}

/** One middle stop dot. */
export interface GradientDot {
  index: number;
  x: number;
  y: number;
  color: string;
}

/** Render model of a gradient. */
export interface GradientOverlayView {
  from: ScreenPoint;
  to: ScreenPoint;
  /** Ribbon color stops (offset 0–1). */
  ribbon: { offset: number; color: string }[];
  ends: [GradientEnd, GradientEnd];
  dots: GradientDot[];
}

/** Point at `t` on the screen line. */
function lerp(a: ScreenPoint, b: ScreenPoint, t: number): ScreenPoint {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

/** Render model of `gradient` in viewport px. */
export function gradientOverlayView(gradient: StepGradient, project: (p: Vec2) => ScreenPoint): GradientOverlayView {
  const from = project(gradient.from);
  const to = project(gradient.to);
  const stops = gradient.stops;
  const endStop = (pos: 0 | 1) => {
    const i = stops.findIndex(s => (pos === 0 ? s.pos <= END_EPS : s.pos >= 1 - END_EPS));
    return i >= 0 ? i : null;
  };
  const ends: [GradientEnd, GradientEnd] = [
    { end: 'from', ...from, color: stopCss(interpolateStops(stops, 0)), stopIndex: endStop(0) },
    { end: 'to', ...to, color: stopCss(interpolateStops(stops, 1)), stopIndex: endStop(1) },
  ];
  const dots: GradientDot[] = [];
  stops.forEach((s, index) => {
    if (s.pos <= END_EPS || s.pos >= 1 - END_EPS) return;
    dots.push({ index, ...lerp(from, to, s.pos), color: stopCss(s.values) });
  });
  const ribbon = stops.map(s => ({ offset: Math.min(1, Math.max(0, s.pos)), color: stopCss(s.values) }));
  return { from, to, ribbon, ends, dots };
}

/** Position 0–1 of the projection of `p` onto `a → b` (screen px). */
export function lineParam(a: ScreenPoint, b: ScreenPoint, p: ScreenPoint): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-9) return 0;
  return Math.min(1, Math.max(0, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
}

/**
 * Step the gradient tool and overlay work on: the selected step, else the
 * chaser's edited step; null when neither is known.
 */
export function gradientStepIndex(selection: EditorSelection | null, activeEditStep: number | undefined): number | null {
  if (selection?.layer === 'steps') {
    const i = Number(selection.id);
    if (Number.isInteger(i) && i >= 0) return i;
  }
  return typeof activeEditStep === 'number' ? activeEditStep : null;
}

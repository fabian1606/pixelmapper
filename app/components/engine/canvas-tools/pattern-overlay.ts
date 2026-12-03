/**
 * Pattern numbers on the canvas (approved UX N-A + R, plan §4.6), pure
 * part: a number badge per fixture after folding (1-2-1-2), only while the
 * pattern segment is selected; with many fixtures (≥ `MANY_FIXTURES`) only
 * the fixtures near the drawn line get a badge, so the canvas stays
 * readable. During a Reassign session the old numbers are hidden and the
 * clicked numbers show in yellow. Also the nearest-fixture fallback for a
 * Reassign click when the canvas hit test is unavailable.
 */
import type { ScreenPoint } from './glyph-geometry';

/** From this many fixtures on, numbers show only near the line. */
export const MANY_FIXTURES = 40;
/** "Near the line" distance (px). */
export const NEAR_LINE_PX = 60;
/** Badge offset from the fixture center (px, up-right). */
export const BADGE_OFFSET_PX = 12;
/** Hint of a Reassign session (approved UX R1). */
export const REASSIGN_HINT = 'Click fixtures in order · Shift-click = same step · or draw a line';
/** Largest distance of a fallback Reassign hit (px). */
export const FIXTURE_HIT_PX = 14;

/** A fixture in px. */
export interface ScreenFixture extends ScreenPoint {
  id: string | number;
}

/** One number badge. */
export interface NumberBadge {
  id: string;
  /** Badge center. */
  x: number;
  y: number;
  n: number;
}

/** Distance of `p` from the segment `a – b` (px). */
export function distanceToSegment(p: ScreenPoint, a: ScreenPoint, b: ScreenPoint): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  const t = len2 < 1e-9 ? 0 : Math.min(1, Math.max(0, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
  return Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t));
}

/**
 * Badges for `numbers` (by fixture id) on `fixtures`. With `MANY_FIXTURES`
 * or more numbered fixtures and a drawn `line`, only those within
 * `NEAR_LINE_PX` of it get one.
 */
export function numberBadges(
  numbers: Readonly<Record<string, number>>,
  fixtures: readonly ScreenFixture[],
  line: { start: ScreenPoint; end: ScreenPoint } | null,
): NumberBadge[] {
  const numbered = fixtures.filter(f => numbers[String(f.id)] !== undefined);
  const nearOnly = !!line && numbered.length >= MANY_FIXTURES;
  const out: NumberBadge[] = [];
  for (const f of numbered) {
    if (nearOnly && distanceToSegment(f, line!.start, line!.end) > NEAR_LINE_PX) continue;
    out.push({ id: String(f.id), x: f.x + BADGE_OFFSET_PX, y: f.y - BADGE_OFFSET_PX, n: numbers[String(f.id)]! });
  }
  return out;
}

/** Nearest fixture within `maxPx` of `p`, or null. */
export function nearestFixture(fixtures: readonly ScreenFixture[], p: ScreenPoint, maxPx = FIXTURE_HIT_PX): ScreenFixture | null {
  let best: ScreenFixture | null = null;
  let bestD = maxPx;
  for (const f of fixtures) {
    const d = Math.hypot(f.x - p.x, f.y - p.y);
    if (d <= bestD) {
      best = f;
      bestD = d;
    }
  }
  return best;
}

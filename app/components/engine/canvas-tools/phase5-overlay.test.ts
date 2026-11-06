// @vitest-environment node
/**
 * Pure Phase 5 canvas helpers (plan §4.6): spot width handle (FR-C),
 * gradient overlay (O-B + O-C), pattern numbers (N-A), texture area (AR-A),
 * Reassign commit, pattern gesture and the expand radius cap.
 */
import { describe, expect, it } from 'vitest';
import { createEffect, createMotionSegment, createTexture } from '~/utils/effects/defaults';
import type { StepGradient, Vec2 } from '~/utils/effects/types';
import { BAND_HANDLE_MARGIN_PX, insideRig, MIN_SPOT_WIDTH, rayExit, rigBounds, widthDragPatch, widthHandleFor } from './spot-width';
import { gradientOverlayView, gradientStepIndex, lineParam } from './gradient-overlay';
import { BADGE_OFFSET_PX, distanceToSegment, MANY_FIXTURES, nearestFixture, numberBadges } from './pattern-overlay';
import { areaDragPatch, areaView, MIN_AREA_SIZE, textureArea } from './area-overlay';
import { applyMotionGesture, expandRadiusFor, maxVisibleRadiusPx, MIN_EXPAND_RADIUS, segmentFromGesture } from './motion-gestures';

/** Normalized → 1000 px. */
const project = (p: Vec2) => ({ x: p.x * 1000, y: p.y * 1000 });

/** A 3×3 rig in the middle of the stage. */
const RIG_POINTS: Vec2[] = [0.3, 0.5, 0.7].flatMap(x => [0.3, 0.5, 0.7].map(y => ({ x, y })));

// ── Spot width (FR-C) ────────────────────────────────────────────────────────

describe('spot width handle (FR-C)', () => {
  const rig = rigBounds(RIG_POINTS, 0)!;
  const travel = createMotionSegment('travel', { origin: { x: 0.2, y: 0.5 }, target: { x: 0.8, y: 0.5 } });

  it('derives the rig from the fixtures', () => {
    expect(rig).toEqual({ minX: 0.3, minY: 0.3, maxX: 0.7, maxY: 0.7 });
    expect(rigBounds([])).toBeNull();
    expect(insideRig({ x: 0.5, y: 0.5 }, rig)).toBe(true);
    expect(insideRig({ x: 0.5, y: 0.1 }, rig)).toBe(false);
    expect(rayExit({ x: 0.5, y: 0.5 }, { x: 0, y: -1 }, rig)).toBeCloseTo(0.2);
    expect(rayExit({ x: 0.1, y: 0.5 }, { x: 0, y: -1 }, rig)).toBe(0);
  });

  it('puts a band handle across the middle of the arrow, outside the rig', () => {
    const h = widthHandleFor(travel, project, 1000, rig)!;
    expect(h.spot).toBe(false);
    expect(h.anchor).toEqual({ x: 500, y: 500 });
    expect(h.x).toBeCloseTo(500);
    expect(h.y).toBeCloseTo(300 - BAND_HANDLE_MARGIN_PX);
    expect(h.edges).toHaveLength(0);
  });

  it('dragged into the rig it becomes a spot with two dashed edges at ±width/2', () => {
    const patch = widthDragPatch(travel, { x: 0.5, y: 0.4 }, rig);
    expect(patch.width).toBeCloseTo(0.2);
    const h = widthHandleFor({ ...travel, ...patch }, project, 1000, rig)!;
    expect(h.spot).toBe(true);
    expect(h.y).toBeCloseTo(400);
    expect(h.edges.map(e => e.y1).sort()).toEqual([400, 600].map(v => expect.closeTo(v)) as never);
    // Dragged out again: band.
    expect(widthDragPatch({ ...travel, ...patch }, { x: 0.5, y: 0.1 }, rig)).toEqual({ width: undefined });
    // Never thinner than the minimum.
    expect(widthDragPatch(travel, { x: 0.5, y: 0.5 }, rig).width).toBe(MIN_SPOT_WIDTH);
  });

  it('puts the rotate handle on the start ray and gives a new spot an orbit radius', () => {
    const rot = createMotionSegment('rotate', { origin: { x: 0.5, y: 0.5 }, target: { x: 0.6, y: 0.5 } });
    const band = widthHandleFor(rot, project, 1000, rig)!;
    expect(band.y).toBeCloseTo(500);
    expect(band.x).toBeCloseTo(700 + BAND_HANDLE_MARGIN_PX);
    const patch = widthDragPatch(rot, { x: 0.65, y: 0.5 }, rig);
    // Orbit = half the reach to the rig corners (0.2·√2 / 2), width across it.
    expect(patch.radius).toBeCloseTo(Math.SQRT2 * 0.1);
    expect(patch.width).toBeCloseTo(2 * Math.abs(0.15 - Math.SQRT2 * 0.1));
    const spot = widthHandleFor({ ...rot, ...patch }, project, 1000, rig)!;
    expect(spot.spot).toBe(true);
    expect(spot.rings).toHaveLength(2);
  });

  it('has no width handle on expand and pattern', () => {
    expect(widthHandleFor(createMotionSegment('expand'), project, 1000, rig)).toBeNull();
    expect(widthDragPatch(createMotionSegment('pattern'), { x: 0.5, y: 0.5 }, rig)).toEqual({});
  });
});

// ── Gradient overlay ─────────────────────────────────────────────────────────

describe('gradient overlay (O-B + O-C)', () => {
  const g: StepGradient = {
    stepIndex: 1,
    from: { x: 0.1, y: 0.5 },
    to: { x: 0.9, y: 0.5 },
    stops: [
      { pos: 0, values: { RED: 0, GREEN: 0, BLUE: 255 } },
      { pos: 0.5, values: { RED: 255, GREEN: 0, BLUE: 0 } },
      { pos: 1, values: { RED: 255, GREEN: 255, BLUE: 255 } },
    ],
    fixtureIds: ['a'],
  };

  it('shows the ends in their stop colors and middle stops as dots', () => {
    const v = gradientOverlayView(g, project);
    expect(v.ends.map(e => [e.end, e.stopIndex, e.color])).toEqual([
      ['from', 0, 'rgb(0, 0, 255)'],
      ['to', 2, 'rgb(255, 255, 255)'],
    ]);
    expect(v.dots).toEqual([{ index: 1, x: 500, y: 500, color: 'rgb(255, 0, 0)' }]);
    expect(v.ribbon.map(r => r.offset)).toEqual([0, 0.5, 1]);
  });

  it('shows an outer stop inside the line as a dot (the end handle has no stop)', () => {
    const v = gradientOverlayView({ ...g, stops: [{ ...g.stops[0]!, pos: 0.2 }, g.stops[2]!] }, project);
    expect(v.ends[0].stopIndex).toBeNull();
    expect(v.ends[0].color).toBe('rgb(0, 0, 255)');
    expect(v.dots.map(d => d.index)).toEqual([0]);
  });

  it('projects the pointer onto the line', () => {
    expect(lineParam({ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 25, y: 40 })).toBeCloseTo(0.25);
    expect(lineParam({ x: 0, y: 0 }, { x: 100, y: 0 }, { x: -50, y: 0 })).toBe(0);
  });

  it('works on the selected step, else the edited step', () => {
    expect(gradientStepIndex({ layer: 'steps', id: '2' }, 0)).toBe(2);
    expect(gradientStepIndex({ layer: 'motion', id: 'm' }, 1)).toBe(1);
    expect(gradientStepIndex(null, undefined)).toBeNull();
  });
});

// ── Pattern numbers ──────────────────────────────────────────────────────────

describe('pattern numbers (N-A)', () => {
  it('puts a badge up-right of every numbered fixture', () => {
    const b = numberBadges({ a: 1, b: 2 }, [{ id: 'a', x: 10, y: 10 }, { id: 'b', x: 50, y: 10 }, { id: 'c', x: 90, y: 10 }], null);
    expect(b).toEqual([
      { id: 'a', x: 10 + BADGE_OFFSET_PX, y: 10 - BADGE_OFFSET_PX, n: 1 },
      { id: 'b', x: 50 + BADGE_OFFSET_PX, y: 10 - BADGE_OFFSET_PX, n: 2 },
    ]);
  });

  it('shows only numbers near the line from ~40 fixtures on', () => {
    const fixtures = Array.from({ length: MANY_FIXTURES }, (_, i) => ({ id: i, x: (i % 10) * 50, y: Math.floor(i / 10) * 100 }));
    const numbers = Object.fromEntries(fixtures.map(f => [String(f.id), 1]));
    const line = { start: { x: 0, y: 0 }, end: { x: 500, y: 0 } };
    expect(numberBadges(numbers, fixtures, line)).toHaveLength(10);
    expect(numberBadges(numbers, fixtures.slice(1), line)).toHaveLength(MANY_FIXTURES - 1);
  });

  it('measures segment distance and finds the nearest fixture', () => {
    expect(distanceToSegment({ x: 50, y: 30 }, { x: 0, y: 0 }, { x: 100, y: 0 })).toBe(30);
    expect(distanceToSegment({ x: 130, y: 40 }, { x: 0, y: 0 }, { x: 100, y: 0 })).toBe(50);
    const fx = [{ id: 'a', x: 0, y: 0 }, { id: 'b', x: 20, y: 0 }];
    expect(nearestFixture(fx, { x: 15, y: 0 })?.id).toBe('b');
    expect(nearestFixture(fx, { x: 100, y: 100 })).toBeNull();
  });
});

// ── Texture area ─────────────────────────────────────────────────────────────

describe('texture area (AR-A)', () => {
  it('uses the default area until one is stored', () => {
    expect(textureArea(createTexture('noise', { anchor: 'space' }))).toEqual({ center: { x: 0.5, y: 0.5 }, size: { x: 0.5, y: 0.5 } });
  });

  it('maps the rectangle with center and corner handle', () => {
    const v = areaView({ center: { x: 0.5, y: 0.5 }, size: { x: 0.4, y: 0.2 } }, project);
    expect(v).toMatchObject({ x: 300, y: 400, w: 400, h: 200, center: { x: 500, y: 500 }, corner: { x: 700, y: 600 } });
  });

  it('moves with the center and sizes symmetrically with the corner', () => {
    const area = { center: { x: 0.5, y: 0.5 }, size: { x: 0.4, y: 0.2 } };
    expect(areaDragPatch(area, 'center', { x: 1.2, y: 0.3 })).toEqual({ center: { x: 1, y: 0.3 }, size: { x: 0.4, y: 0.2 } });
    const sized = areaDragPatch(area, 'corner', { x: 0.8, y: 0.6 });
    expect(sized.size.x).toBeCloseTo(0.6);
    expect(sized.size.y).toBeCloseTo(0.2);
    expect(areaDragPatch(area, 'corner', { x: 0.5, y: 0.5 }).size).toEqual({ x: MIN_AREA_SIZE, y: MIN_AREA_SIZE });
  });
});

// ── Gestures ─────────────────────────────────────────────────────────────────

describe('pattern gesture and expand cap', () => {
  it('creates a pattern segment ordered by the dragged line', () => {
    const g = { tool: 'pattern' as const, start: { x: 0.1, y: 0.5 }, end: { x: 0.9, y: 0.5 }, dragPx: 200 };
    const res = applyMotionGesture(createEffect('color', 'motion', ['a']), g)!;
    const seg = res.effect.motion.items[0]!;
    expect(seg.kind).toBe('pattern');
    expect(seg.pattern).toEqual({ unit: 'fixture', order: 'drawn', fold: 2, line: { from: { x: 0.1, y: 0.5 }, to: { x: 0.9, y: 0.5 } } });
    expect(segmentFromGesture({ ...g, dragPx: 2 })).toBeNull();
  });

  it('caps the expand radius to the visible area', () => {
    expect(expandRadiusFor({ x: 0.5, y: 0.5 }, [{ x: 0.9, y: 0.5 }], 0.1)).toBeCloseTo(0.1);
    expect(expandRadiusFor({ x: 0.5, y: 0.5 }, [{ x: 0.9, y: 0.5 }], 0)).toBe(MIN_EXPAND_RADIUS);
    expect(maxVisibleRadiusPx({ x: 100, y: 500 }, { left: 0, top: 0, right: 600, bottom: 1000 })).toBe(88);
    expect(maxVisibleRadiusPx({ x: 700, y: 500 }, { left: 0, top: 0, right: 600, bottom: 1000 })).toBe(0);
  });
});

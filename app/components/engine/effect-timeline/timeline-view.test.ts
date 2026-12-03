// @vitest-environment node
/**
 * Zoom window of the effect timeline: clamping, zoom around an anchor,
 * scrolling, mapping to lane percent and the zoom-dependent tick/snap step.
 */
import { describe, expect, it } from 'vitest';
import { axisPct, FIT_VIEW, MAX_ZOOM, panBy, resolveView, viewTickStep, zoomAt } from './timeline-view';

describe('timeline view', () => {
  it('fit shows the whole axis', () => {
    expect(resolveView(FIT_VIEW, 32)).toEqual({ start: 0, span: 32 });
  });

  it('zooms around the anchor and keeps it in place on screen', () => {
    const z = zoomAt(FIT_VIEW, 32, 4, 16);
    const v = resolveView(z, 32);
    expect(v.span).toBe(8);
    expect(axisPct(v, 16)).toBeCloseTo(50, 9);
  });

  it('clamps zoom and scroll into the axis', () => {
    expect(resolveView(zoomAt(FIT_VIEW, 32, 1000, 0), 32).span).toBeCloseTo(32 / MAX_ZOOM, 9);
    expect(resolveView(zoomAt(FIT_VIEW, 32, 0.1, 0), 32).span).toBe(32);
    const z = zoomAt(FIT_VIEW, 32, 4, 0);
    expect(resolveView(panBy(z, 32, 100), 32).start).toBe(24);
    expect(resolveView(panBy(z, 32, -100), 32).start).toBe(0);
  });

  it('keeps the zoom when the axis length changes', () => {
    const z = zoomAt(FIT_VIEW, 32, 4, 32);
    expect(resolveView(z, 16)).toEqual({ start: 12, span: 4 });
  });

  it('the tick/snap step gets finer when zoomed in', () => {
    // 32 beats on 400 px → ≥ 0.64 beats per 8 px → 1 beat.
    expect(viewTickStep({ start: 0, span: 32 }, 'beat', 400)).toBe(1);
    // 2 beats on 400 px → 0.04 → 1/16 beat.
    expect(viewTickStep({ start: 0, span: 2 }, 'beat', 400)).toBe(1 / 16);
  });
});

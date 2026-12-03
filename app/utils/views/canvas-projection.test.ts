/**
 * Canvas projection of fixtures (view faces plan, Phase 3): matrix, origin
 * and depth of the rs-engine-canvas payload per view face.
 */
import { describe, expect, it } from 'vitest';
import type { Fixture } from '~/utils/engine/core/fixture';
import { canvasOrigin, canvasTransform, localProjector } from './canvas-projection';

/** Minimal oriented fixture. */
function fixture(over: Partial<Fixture> = {}): Fixture {
  return {
    fixturePosition: { x: 0.25, y: 0.5 },
    fixtureSize: { x: 2, y: 1 },
    rotation: 0,
    tiltX: 0,
    rollZ: 0,
    positionZ: 0.1,
    ...over,
  } as Fixture;
}

describe('canvasTransform', () => {
  it('is the plain rotation in top without tilt', () => {
    const t = canvasTransform(fixture({ rotation: 30 }), 'top');
    const a = (30 * Math.PI) / 180;
    expect(t).toEqual([Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a)]);
  });

  it('matches the rotation through the 3D path too', () => {
    // A tiny tilt takes the 3D path; it must agree with the flat matrix.
    const t = canvasTransform(fixture({ rotation: 30, tiltX: 1e-9 }), 'top');
    const a = (30 * Math.PI) / 180;
    [Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a)].forEach((v, i) => expect(t[i]).toBeCloseTo(v, 6));
  });

  it('collapses the local y axis when it points at the camera', () => {
    // Tilt 90°: local y points along the height axis (down for +90°) → top
    // sees a line, front sees the full body (local y = screen down).
    const top = canvasTransform(fixture({ tiltX: 90 }), 'top');
    expect(top.map(v => Math.round(v * 1e9) / 1e9 + 0)).toEqual([1, 0, 0, 0]);
    const front = canvasTransform(fixture({ tiltX: 90 }), 'front');
    expect(front.map(v => Math.round(v * 1e9) / 1e9 + 0)).toEqual([1, 0, 0, 1]);
  });
});

describe('canvasOrigin', () => {
  it('projects the origin and its depth per face', () => {
    expect(canvasOrigin(fixture(), 'top')).toEqual({ worldX: 0.25, worldY: 0.5, depth: -0.1 });
    expect(canvasOrigin(fixture(), 'front')).toEqual({ worldX: 0.25, worldY: -0.1, depth: -0.5 });
    expect(canvasOrigin(fixture(), 'left')).toEqual({ worldX: 0.5, worldY: -0.1, depth: 0.25 });
  });
});

describe('localProjector', () => {
  it('maps local pixels to world pixels in side faces', () => {
    const p = localProjector(fixture(), 'front')({ x: 30, y: 10 });
    // Front: u = x, v = −z; the local y offset is depth only.
    expect(p.x).toBeCloseTo(0.25 * 3000 + 30);
    expect(p.y).toBeCloseTo(-0.1 * 3000);
  });
});

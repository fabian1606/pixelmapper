import { describe, it, expect } from 'vitest';
import type { Fixture } from './core/fixture';
import type { FixtureGroup } from './core/group';
import { fixtureCenterWorld, fixtureFootprint, pointInFootprint, selectedLeafFixtures, swapByCenters } from './swap-positions';

/** Lightweight fake: the helpers only read id, parent, linkedIn, kind and fixturePosition. */
function fx(id: string, x: number, y: number): Fixture {
  return { id, parent: null, linkedIn: [], kind: null, fixturePosition: { x, y } } as unknown as Fixture;
}

describe('fixtureCenterWorld', () => {
  it('scales the normalized position to world pixels', () => {
    expect(fixtureCenterWorld(fx('a', 0.25, 0.5), 1000, 400)).toEqual({ x: 250, y: 200 });
  });
});

describe('fixtureCenterWorld in a view face', () => {
  it('projects the 3D origin onto the face (front: v = −height)', () => {
    const f = { ...fx('a', 0.25, 0.5), positionZ: 0.1 } as unknown as Fixture;
    expect(fixtureCenterWorld(f, 1000, 400, 'front')).toEqual({ x: 250, y: -40 });
    // Top ignores the height, as before view faces.
    expect(fixtureCenterWorld(f, 1000, 400, 'top')).toEqual({ x: 250, y: 200 });
  });
});

describe('fixtureFootprint in a view face', () => {
  it('flattens a floor-parallel fixture seen from the front to the minimum height', () => {
    const f = { ...fx('a', 0.5, 0.5), fixtureSize: { x: 2, y: 1 }, rotation: 0, tiltX: 0, rollZ: 0, positionZ: 0 } as unknown as Fixture;
    const top = fixtureFootprint(f);
    const front = fixtureFootprint(f, 'front');
    expect(front.rotation).toBe(0);
    expect(front.halfW).toBeCloseTo(top.halfW);
    expect(front.halfH).toBe(8);
  });
});

describe('swapByCenters in a view face', () => {
  it('swaps x and height in front, keeps the depth (y)', () => {
    const r = swapByCenters(
      { pos: { x: 0.1, y: 0.2 }, z: 0, center: { x: 100, y: 0 } },
      { pos: { x: 0.7, y: 0.4 }, z: 0.3, center: { x: 700, y: -300 } },
      1000, 1000, 'front',
    );
    expect(r.a.x).toBeCloseTo(0.7);
    expect(r.a.y).toBeCloseTo(0.2);
    expect(r.a.z).toBeCloseTo(0.3);
    expect(r.b.x).toBeCloseTo(0.1);
    expect(r.b.y).toBeCloseTo(0.4);
    expect(r.b.z).toBeCloseTo(0);
  });

  it('leaves the height out in top and bottom', () => {
    const a = { pos: { x: 0.1, y: 0.2 }, z: 0.5, center: { x: 100, y: 200 } };
    const b = { pos: { x: 0.7, y: 0.4 }, z: 0.1, center: { x: 700, y: 400 } };
    expect(swapByCenters(a, b, 1000, 1000).a.z).toBeUndefined();
    const bottom = swapByCenters(
      { ...a, center: { x: 100, y: 800 } }, { ...b, center: { x: 700, y: 600 } }, 1000, 1000, 'bottom',
    );
    expect(bottom.a.z).toBeUndefined();
    expect(bottom.a.x).toBeCloseTo(0.7);
    expect(bottom.a.y).toBeCloseTo(0.4);
  });
});

describe('swapByCenters', () => {
  it('exchanges the positions of two regular fixtures', () => {
    const r = swapByCenters(
      { pos: { x: 0.1, y: 0.2 }, center: { x: 100, y: 200 } },
      { pos: { x: 0.7, y: 0.4 }, center: { x: 700, y: 400 } },
      1000, 1000,
    );
    expect(r.a.x).toBeCloseTo(0.7);
    expect(r.a.y).toBeCloseTo(0.4);
    expect(r.b.x).toBeCloseTo(0.1);
    expect(r.b.y).toBeCloseTo(0.2);
  });

  it('swaps visual centers when origin and center differ (kind fixtures)', () => {
    // a's center sits 50px right of its origin; after the swap it must be at b's center.
    const r = swapByCenters(
      { pos: { x: 0.1, y: 0.1 }, center: { x: 150, y: 100 } },
      { pos: { x: 0.5, y: 0.5 }, center: { x: 500, y: 500 } },
      1000, 1000,
    );
    expect(r.a.x * 1000 + 50).toBeCloseTo(500);
    expect(r.b.x * 1000).toBeCloseTo(150);
  });
});

describe('selectedLeafFixtures', () => {
  it('includes fixtures selected directly or through an ancestor group', () => {
    const a = fx('a', 0, 0);
    const b = fx('b', 0, 0);
    const c = fx('c', 0, 0);
    const g = { id: 'g', parent: null, children: [b] } as unknown as FixtureGroup;
    (b as { parent: FixtureGroup | null }).parent = g;
    expect(selectedLeafFixtures([a, b, c], new Set(['a', 'g'])).map(f => f.id)).toEqual(['a', 'b']);
  });
});

describe('pointInFootprint', () => {
  const center = { x: 100, y: 100 };

  it('hits inside and misses outside an axis-aligned box', () => {
    const fp = { halfW: 20, halfH: 10, rotation: 0 };
    expect(pointInFootprint({ x: 115, y: 105 }, center, fp)).toBe(true);
    expect(pointInFootprint({ x: 100, y: 115 }, center, fp)).toBe(false);
  });

  it('honors rotation and padding', () => {
    const fp = { halfW: 20, halfH: 10, rotation: 90 };
    // Rotated 90°: the long side now runs vertically.
    expect(pointInFootprint({ x: 100, y: 115 }, center, fp)).toBe(true);
    expect(pointInFootprint({ x: 115, y: 100 }, center, fp)).toBe(false);
    expect(pointInFootprint({ x: 115, y: 100 }, center, fp, 6)).toBe(true);
  });
});

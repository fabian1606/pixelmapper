// @vitest-environment node
/**
 * Tests for true 3D head positions: flat fixtures match the 2D transform,
 * tilt / roll lift heads into z, and the matrix convention matches the
 * three.js Euler used by the 3D viewport.
 */
import { describe, expect, it } from 'vitest';
import { Euler, Matrix4 } from 'three';
import { Fixture } from '~/utils/engine/core/fixture';
import { Beam } from '~/utils/engine/core/beam';
import { beamWorldPx } from '~/utils/kinds/kind-host';
import { WORLD_WIDTH, FIXTURE_RADIUS } from '~/utils/engine/constants';
import { anglesToMat3, beamWorld3, isFixtureOriented, mat3ToAngles } from './fixture-world-3d';

/** A bar with `n` heads along local x. */
function bar(n: number, opts: { rotation?: number; tiltX?: number; rollZ?: number; z?: number } = {}): Fixture {
  const f = new Fixture('bar');
  f.fixturePosition = { x: 0.5, y: 0.5 };
  f.fixtureSize = { x: 4, y: 1 };
  f.rotation = opts.rotation ?? 0;
  f.tiltX = opts.tiltX ?? 0;
  f.rollZ = opts.rollZ ?? 0;
  f.positionZ = opts.z ?? 0;
  f.beams = Array.from({ length: n }, (_, i) => new Beam(`b${i}`, -0.5 + (i + 0.5) / n, 0));
  return f;
}

describe('beamWorld3', () => {
  it('matches the 2D beam position for flat fixtures', () => {
    for (const rotation of [0, 37, 90, 215]) {
      const f = bar(4, { rotation, z: 0.1 });
      for (const b of f.beams) {
        const p = beamWorld3(f, b);
        const q = beamWorldPx(f, b);
        expect(p.x).toBeCloseTo(q.x / WORLD_WIDTH, 9);
        expect(p.y).toBeCloseTo(q.y / WORLD_WIDTH, 9);
        expect(p.z).toBeCloseTo(0.1, 9);
      }
    }
  });

  it('stands a bar upright with roll 90 (heads share x/y, spread in z)', () => {
    const f = bar(4, { rollZ: 90, z: 0.2 });
    const pts = f.beams.map(b => beamWorld3(f, b));
    for (const p of pts) {
      expect(p.x).toBeCloseTo(0.5, 9);
      expect(p.y).toBeCloseTo(0.5, 9);
    }
    const len = 4 * FIXTURE_RADIUS * 2 / WORLD_WIDTH;
    expect(pts[3]!.z - pts[0]!.z).toBeCloseTo(len * 0.75, 9);
    expect(pts[0]!.z).toBeCloseTo(0.2 - len * 0.375, 9);
  });

  it('flags tilted or rolled fixtures as oriented', () => {
    expect(isFixtureOriented(bar(2))).toBe(false);
    expect(isFixtureOriented(bar(2, { rotation: 90 }))).toBe(false);
    expect(isFixtureOriented(bar(2, { tiltX: 30 }))).toBe(true);
    expect(isFixtureOriented(bar(2, { rollZ: -90 }))).toBe(true);
  });
});

describe('rotation matrices', () => {
  const cases = [
    { rotation: 0, tiltX: 0, rollZ: 0 },
    { rotation: 30, tiltX: 20, rollZ: -40 },
    { rotation: -120, tiltX: 75, rollZ: 10 },
    { rotation: 90, tiltX: -45, rollZ: 90 },
  ];

  it('matches three.js Euler(tilt, −yaw, roll, YXZ) like the 3D viewport', () => {
    const d = Math.PI / 180;
    for (const a of cases) {
      const m = anglesToMat3(a);
      const e = new Matrix4().makeRotationFromEuler(new Euler(a.tiltX * d, -a.rotation * d, a.rollZ * d, 'YXZ')).elements;
      // three stores column-major: element (row i, col j) = e[j * 4 + i].
      for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) expect(m[i * 3 + j]).toBeCloseTo(e[j * 4 + i]!, 9);
    }
  });

  it('round-trips angles through the matrix', () => {
    for (const a of cases) {
      const back = mat3ToAngles(anglesToMat3(a));
      expect(back.rotation).toBeCloseTo(a.rotation, 6);
      expect(back.tiltX).toBeCloseTo(a.tiltX, 6);
      expect(back.rollZ).toBeCloseTo(a.rollZ, 6);
    }
  });
});

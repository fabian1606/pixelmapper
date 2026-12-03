/**
 * True 3D positions of fixture heads (view faces plan, Phase 1).
 *
 * A fixture's orientation is yaw (`rotation`, clockwise on the y-down
 * canvas), tilt (`tiltX`) and roll (`rollZ`), all in degrees and applied in
 * the fixture's own frame: R = Ryaw · Rtilt · Rroll (three.js Euler order
 * 'YXZ', the same convention as `fixtureEuler` in the 3D viewport).
 *
 * Internally the math runs in a three-like right-handed frame in world
 * pixels: X = canvas x (right), Y = height (up), Z = canvas y (down on the
 * canvas). A fixture-local point (lx, ly) on the canvas plus an optional
 * local height lz maps to (X, Y, Z) = (lx, lz, ly) before rotation.
 *
 * Results are normalized world coordinates: x and y as on the 2D canvas
 * (fractions of WORLD_WIDTH / WORLD_HEIGHT), z the height above the floor
 * in the same unit as x (fraction of WORLD_WIDTH, like `positionZ`).
 * Pure math (no three.js) so the worker, tests and agent tools can use it.
 */
import type { Vec2 } from '@pixelmapper/extension-api';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Beam } from '~/utils/engine/core/beam';
import { WORLD_WIDTH, WORLD_HEIGHT, FIXTURE_RADIUS } from '~/utils/engine/constants';

// ── Types ────────────────────────────────────────

/** A point or direction in normalized world space (z = height). */
export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

/** Row-major 3×3 matrix in the three-like frame (X right, Y up, Z = canvas y). */
export type Mat3 = [number, number, number, number, number, number, number, number, number];

/** Orientation angles as stored on a fixture (degrees). */
export interface FixtureAngles {
  rotation: number;
  tiltX: number;
  rollZ: number;
}

/** The fixture fields this module reads. */
export type OrientedFixture = Pick<Fixture, 'fixturePosition' | 'fixtureSize' | 'rotation' | 'tiltX' | 'rollZ' | 'positionZ'>;

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
/** Angles below this (degrees) count as "not oriented". */
export const ORIENTATION_EPSILON_DEG = 0.5;

// ── Matrices ─────────────────────────────────────

/** Matrix product a · b. */
export function mulMat3(a: Mat3, b: Mat3): Mat3 {
  const r = new Array(9).fill(0) as Mat3;
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      r[i * 3 + j] = a[i * 3]! * b[j]! + a[i * 3 + 1]! * b[3 + j]! + a[i * 3 + 2]! * b[6 + j]!;
    }
  }
  return r;
}

/** Applies a matrix to a three-frame vector [X, Y, Z]. */
function applyMat3(m: Mat3, v: [number, number, number]): [number, number, number] {
  return [
    m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
    m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
    m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
  ];
}

/** Rotation about a unit axis (three frame) by an angle in radians (Rodrigues). */
export function axisAngleMat3(axis: [number, number, number], rad: number): Mat3 {
  const [x, y, z] = axis;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const t = 1 - c;
  return [
    t * x * x + c, t * x * y - s * z, t * x * z + s * y,
    t * x * y + s * z, t * y * y + c, t * y * z - s * x,
    t * x * z - s * y, t * y * z + s * x, t * z * z + c,
  ];
}

/** Rotation matrix of a set of angles: Ry(−yaw) · Rx(tilt) · Rz(roll). */
export function anglesToMat3(a: FixtureAngles): Mat3 {
  const ry = axisAngleMat3([0, 1, 0], -(a.rotation || 0) * DEG2RAD);
  const rx = axisAngleMat3([1, 0, 0], (a.tiltX || 0) * DEG2RAD);
  const rz = axisAngleMat3([0, 0, 1], (a.rollZ || 0) * DEG2RAD);
  return mulMat3(mulMat3(ry, rx), rz);
}

/**
 * Decomposes a rotation matrix back into fixture angles (inverse of
 * `anglesToMat3`, same formulas as three.js `Euler.setFromRotationMatrix`
 * for order 'YXZ'). Angles come back in (−180, 180].
 */
export function mat3ToAngles(m: Mat3): FixtureAngles {
  const m23 = m[5];
  const x = Math.asin(-Math.max(-1, Math.min(1, m23)));
  let y: number;
  let z: number;
  if (Math.abs(m23) < 0.9999999) {
    y = Math.atan2(m[2], m[8]);
    z = Math.atan2(m[3], m[4]);
  } else {
    // Gimbal lock: fold roll into yaw.
    y = Math.atan2(-m[6], m[0]);
    z = 0;
  }
  const clean = (deg: number) => {
    const r = Math.round(deg * 1e6) / 1e6;
    return r === 0 ? 0 : r; // no −0
  };
  return { rotation: clean(-y * RAD2DEG), tiltX: clean(x * RAD2DEG), rollZ: clean(z * RAD2DEG) };
}

/** Rotation matrix of a fixture. */
export function fixtureMat3(f: Pick<Fixture, 'rotation' | 'tiltX' | 'rollZ'>): Mat3 {
  return anglesToMat3({ rotation: f.rotation || 0, tiltX: f.tiltX || 0, rollZ: f.rollZ || 0 });
}

/** True when the fixture is tilted or rolled (not lying flat on the canvas plane). */
export function isFixtureOriented(f: Pick<Fixture, 'tiltX' | 'rollZ'>): boolean {
  return Math.abs(f.tiltX || 0) > ORIENTATION_EPSILON_DEG || Math.abs(f.rollZ || 0) > ORIENTATION_EPSILON_DEG;
}

// ── Points ───────────────────────────────────────

/**
 * Fixture-local point → normalized world. `localPx` is in world pixels in the
 * fixture's unrotated frame (kind `offsetPx`, or a classic beam's scaled
 * local offset); `localUpPx` is an optional local height in world pixels.
 */
export function fixtureLocalToWorld3(f: OrientedFixture, localPx: Vec2, localUpPx = 0): Vec3 {
  const [X, Y, Z] = applyMat3(fixtureMat3(f), [localPx.x, localUpPx, localPx.y]);
  const z0 = Number.isFinite(f.positionZ) ? f.positionZ : 0;
  return {
    x: f.fixturePosition.x + X / WORLD_WIDTH,
    y: f.fixturePosition.y + Z / WORLD_HEIGHT,
    z: z0 + Y / WORLD_WIDTH,
  };
}

/** A fixture-local direction (world pixels, unrotated frame) → normalized world direction. */
export function fixtureDirToWorld3(f: Pick<Fixture, 'rotation' | 'tiltX' | 'rollZ'>, localPx: Vec2, localUpPx = 0): Vec3 {
  const [X, Y, Z] = applyMat3(fixtureMat3(f), [localPx.x, localUpPx, localPx.y]);
  return { x: X / WORLD_WIDTH, y: Z / WORLD_HEIGHT, z: Y / WORLD_WIDTH };
}

/**
 * Local offset of a beam in world pixels (unrotated frame): kind beams use
 * `offsetPx`, classic beams their normalized ±0.5 offset across the
 * footprint (as `beamWorldPx`), `localZ` scaled like the x-footprint.
 */
export function beamLocalPx(f: Pick<Fixture, 'fixtureSize'>, beam: Pick<Beam, 'localX' | 'localY' | 'localZ' | 'offsetPx'>): { p: Vec2; up: number } {
  if (beam.offsetPx) return { p: beam.offsetPx, up: 0 };
  const sx = (f.fixtureSize?.x ?? 1) * FIXTURE_RADIUS * 2;
  const sy = (f.fixtureSize?.y ?? 1) * FIXTURE_RADIUS * 2;
  return { p: { x: beam.localX * sx, y: beam.localY * sy }, up: (beam.localZ || 0) * sx };
}

/** True 3D world position of a beam (normalized; the 3D counterpart of `beamWorldPx`). */
export function beamWorld3(f: OrientedFixture, beam: Pick<Beam, 'localX' | 'localY' | 'localZ' | 'offsetPx'>): Vec3 {
  const { p, up } = beamLocalPx(f, beam);
  return fixtureLocalToWorld3(f, p, up);
}

/** Fixture origin in normalized world space. */
export function fixtureOrigin3(f: Pick<Fixture, 'fixturePosition' | 'positionZ'>): Vec3 {
  return { x: f.fixturePosition.x, y: f.fixturePosition.y, z: Number.isFinite(f.positionZ) ? f.positionZ : 0 };
}

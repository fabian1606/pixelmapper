/**
 * View faces (view faces plan, Phase 2): orthographic projections of the
 * true 3D world onto one face of a cube around the stage.
 *
 * World: x right, y down on the top view (toward the front of the stage),
 * z = height, all normalized (see `fixture-world-3d.ts`). A face maps a
 * world point to canvas coordinates (u right, v down) and a depth d
 * (smaller = closer to the camera):
 *
 * | face   | camera looks …     | u     | v     | d  |
 * |--------|--------------------|-------|-------|----|
 * | top    | down               | x     | y     | −z |
 * | bottom | up                 | x     | 1 − y | z  |
 * | front  | from +y toward −y  | x     | −z    | −y |
 * | back   | from −y toward +y  | 1 − x | −z    | y  |
 * | right  | from +x toward −x  | 1 − y | −z    | −x |
 * | left   | from −x toward +x  | y     | −z    | x  |
 *
 * `top` is the identity, so projects and effects without tilted fixtures
 * behave as before. Height is unbounded: the floor (z = 0) sits at v = 0
 * in the side faces and everything above has negative v.
 *
 * Mirrored in Rust by `rs-engine/core/src/view.rs` (ids and table must match).
 */
import type { Vec2 } from '@pixelmapper/extension-api';
import type { Fixture } from '~/utils/engine/core/fixture';
import {
  axisAngleMat3,
  fixtureMat3,
  fixtureOrigin3,
  mat3ToAngles,
  mulMat3,
  type FixtureAngles,
  type Vec3,
} from '~/utils/geometry/fixture-world-3d';

// ── Faces ────────────────────────────────────────

/** One face of the view cube. */
export type ViewFace = 'top' | 'bottom' | 'front' | 'back' | 'left' | 'right';

/** All faces in cube order. */
export const VIEW_FACES: readonly ViewFace[] = ['top', 'bottom', 'front', 'back', 'left', 'right'];

/** The default face (the classic 2D top view). */
export const DEFAULT_VIEW_FACE: ViewFace = 'top';

/** Wire ids (effects / modifiers packets; must match `view.rs`). */
export const VIEW_FACE_ID: Record<ViewFace, number> = { top: 0, bottom: 1, front: 2, back: 3, left: 4, right: 5 };

/** True for a valid face string. */
export function isViewFace(v: unknown): v is ViewFace {
  return typeof v === 'string' && (VIEW_FACES as readonly string[]).includes(v);
}

/** A face, or the default for a missing / unknown value. */
export function viewFaceOrDefault(v: unknown): ViewFace {
  return isViewFace(v) ? v : DEFAULT_VIEW_FACE;
}

/** Canvas axes of a face: u = cu + U·p, v = cv + V·p, d = D·p. */
interface FaceAxes {
  U: Vec3;
  V: Vec3;
  D: Vec3;
  cu: number;
  cv: number;
}

const v3 = (x: number, y: number, z: number): Vec3 => ({ x, y, z });

const FACE_AXES: Record<ViewFace, FaceAxes> = {
  top: { U: v3(1, 0, 0), V: v3(0, 1, 0), D: v3(0, 0, -1), cu: 0, cv: 0 },
  bottom: { U: v3(1, 0, 0), V: v3(0, -1, 0), D: v3(0, 0, 1), cu: 0, cv: 1 },
  front: { U: v3(1, 0, 0), V: v3(0, 0, -1), D: v3(0, -1, 0), cu: 0, cv: 0 },
  back: { U: v3(-1, 0, 0), V: v3(0, 0, -1), D: v3(0, 1, 0), cu: 1, cv: 0 },
  right: { U: v3(0, -1, 0), V: v3(0, 0, -1), D: v3(-1, 0, 0), cu: 1, cv: 0 },
  left: { U: v3(0, 1, 0), V: v3(0, 0, -1), D: v3(1, 0, 0), cu: 0, cv: 0 },
};

const dot = (a: Vec3, b: Vec3) => a.x * b.x + a.y * b.y + a.z * b.z;

// ── Projection ───────────────────────────────────

/** Canvas position and depth of a projected point. */
export interface Projected {
  u: number;
  v: number;
  /** Depth along the view direction; smaller = closer to the camera. */
  d: number;
}

/** Projects a normalized world point onto a face. */
export function project(face: ViewFace, p: Vec3): Projected {
  const a = FACE_AXES[face];
  return { u: a.cu + dot(a.U, p), v: a.cv + dot(a.V, p), d: dot(a.D, p) };
}

/**
 * `project(face, { x, y, z })` canvas coordinates written into `out`
 * (same arithmetic, no objects): for loops over every fixture (marquee).
 */
export function projectUvInto(face: ViewFace, x: number, y: number, z: number, out: { u: number; v: number }): void {
  const a = FACE_AXES[face];
  out.u = a.cu + (a.U.x * x + a.U.y * y + a.U.z * z);
  out.v = a.cv + (a.V.x * x + a.V.y * y + a.V.z * z);
}

/** Projects a world direction (no offsets) onto a face's canvas axes. */
export function projectDir(face: ViewFace, dir: Vec3): Vec2 {
  const a = FACE_AXES[face];
  return { x: dot(a.U, dir), y: dot(a.V, dir) };
}

/**
 * Inverse of `project` for the two canvas axes: returns `keep` moved so it
 * projects to (u, v); its depth component stays unchanged.
 */
export function unproject(face: ViewFace, u: number, v: number, keep: Vec3): Vec3 {
  const a = FACE_AXES[face];
  const cur = project(face, keep);
  const du = u - cur.u;
  const dv = v - cur.v;
  return {
    x: keep.x + du * a.U.x + dv * a.V.x,
    y: keep.y + du * a.U.y + dv * a.V.y,
    z: keep.z + du * a.U.z + dv * a.V.z,
  };
}

/** A canvas delta (du, dv) as a world delta for a face (depth unchanged). */
export function unprojectDelta(face: ViewFace, du: number, dv: number): Vec3 {
  const a = FACE_AXES[face];
  return {
    x: du * a.U.x + dv * a.V.x,
    y: du * a.U.y + dv * a.V.y,
    z: du * a.U.z + dv * a.V.z,
  };
}

/** A fixture's origin projected onto a face (normalized canvas u/v as x/y). */
export function fixtureFacePoint(f: Pick<Fixture, 'fixturePosition' | 'positionZ'>, face: ViewFace): Vec2 {
  if (face === 'top') return { x: f.fixturePosition.x, y: f.fixturePosition.y };
  const p = project(face, fixtureOrigin3(f));
  return { x: p.u, y: p.v };
}

/** True for faces that look along the height axis (yaw is a screen rotation there). */
export function isHorizontalFace(face: ViewFace): boolean {
  return face === 'top' || face === 'bottom';
}

// ── Rotation in a view ───────────────────────────

/**
 * Angles after rotating a fixture clockwise on screen by `deltaDeg` in a face,
 * i.e. about the axis that points at the camera (view faces plan, F2). In
 * `top` this only changes `rotation` (yaw); in other faces the new pose is
 * composed as a matrix and decomposed back into yaw / tilt / roll, so
 * angles that were not touched may change too.
 */
export function rotateInView(f: Pick<Fixture, 'rotation' | 'tiltX' | 'rollZ'>, face: ViewFace, deltaDeg: number): FixtureAngles {
  if (face === 'top') {
    return { rotation: (f.rotation || 0) + deltaDeg, tiltX: f.tiltX || 0, rollZ: f.rollZ || 0 };
  }
  // Screen-clockwise turns the u axis toward the v axis: a rotation about
  // N = U × V in the right-handed three frame (X = x, Y = z, Z = y).
  const a = FACE_AXES[face];
  const U: [number, number, number] = [a.U.x, a.U.z, a.U.y];
  const V: [number, number, number] = [a.V.x, a.V.z, a.V.y];
  const N: [number, number, number] = [
    U[1] * V[2] - U[2] * V[1],
    U[2] * V[0] - U[0] * V[2],
    U[0] * V[1] - U[1] * V[0],
  ];
  const r = mulMat3(axisAngleMat3(N, deltaDeg * (Math.PI / 180)), fixtureMat3(f));
  return mat3ToAngles(r);
}

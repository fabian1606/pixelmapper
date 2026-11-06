/**
 * Editing fixtures in a view face (view faces plan, Phases 4 and 8).
 *
 * The 2D canvas shows the projection of the current face: a fixture's
 * canvas position is `project(face, origin3) * (WORLD_WIDTH, WORLD_HEIGHT)`.
 * Drags and rotations are measured on that canvas and mapped back into the
 * 3D world here, so the gesture code in `use-selection.ts` stays face-agnostic.
 *
 * In `top` every function reduces exactly to the classic 2D behavior
 * (x/y move, yaw-only rotation, group orbit in the x/y plane).
 */
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Point } from './use-camera';
import { applyRotationDelta, orbitPoint, wrapDegrees, type RotationTarget } from '~/utils/engine/group-rotation';
import { fixtureOrigin3, type Vec3 } from '~/utils/geometry/fixture-world-3d';
import { project, rotateInView, unproject, unprojectDelta, type ViewFace } from '~/utils/views/view-faces';

// ── Positions ────────────────────────────────────

/** Canvas position (world pixels) of a fixture origin in a face. */
export function fixtureCanvasPoint(face: ViewFace, f: Pick<Fixture, 'fixturePosition' | 'positionZ'>, w: number, h: number): Point {
  const p = project(face, fixtureOrigin3(f));
  return { x: p.u * w, y: p.v * h };
}

/** True when moving in this face can change a fixture's height. */
export function faceMovesHeight(face: ViewFace): boolean {
  return face !== 'top' && face !== 'bottom';
}

/**
 * World delta for a canvas drag delta (world pixels) in a face. The height
 * part is clamped so no moving fixture sinks below the floor (z ≥ 0); the
 * clamp uses the lowest start height so the selection stays rigid.
 */
export function dragWorldDelta(face: ViewFace, dxPx: number, dyPx: number, w: number, h: number, minStartZ: number): Vec3 {
  const d = unprojectDelta(face, dxPx / w, dyPx / h);
  const floor = -Math.max(0, minStartZ);
  if (d.z < floor) d.z = floor;
  return d;
}

/** Applies a world delta to a fixture relative to its drag-start origin. */
export function applyDragDelta(f: Fixture, face: ViewFace, start: Vec3, d: Vec3): void {
  f.fixturePosition.x = start.x + d.x;
  f.fixturePosition.y = start.y + d.y;
  // Top / bottom never touch the height (identical to the classic 2D move).
  if (faceMovesHeight(face)) f.positionZ = start.z + d.z;
}

// ── Rotation ─────────────────────────────────────

/** Start state of one fixture for a rotation gesture in a face. */
export interface FaceRotationTarget extends RotationTarget {
  /** Start tilt / roll (degrees). */
  tiltX: number;
  rollZ: number;
  /** Start origin in the world (depth is kept while orbiting). */
  origin: Vec3;
  /** Group pivot in the face's canvas plane (normalized u, v); null → spins in place. */
  pivotUv: { u: number; v: number } | null;
}

/**
 * Extends the classic rotation targets with what a non-top face needs:
 * start tilt/roll, the 3D origin and the group pivot in (u, v) (center of
 * the members' projected bounding box).
 */
export function toFaceRotationTargets(targets: RotationTarget[], fixtures: Fixture[], face: ViewFace): FaceRotationTarget[] {
  const byId = new Map(fixtures.map(f => [f.id, f]));
  const out: FaceRotationTarget[] = targets.map((t) => {
    const f = byId.get(t.id);
    return {
      ...t,
      tiltX: f?.tiltX || 0,
      rollZ: f?.rollZ || 0,
      origin: f ? fixtureOrigin3(f) : { x: t.x, y: t.y, z: 0 },
      pivotUv: null,
    };
  });
  // Members of one group share the same pivot object; recompute it in (u, v).
  const groups = new Map<RotationTarget['pivot'], FaceRotationTarget[]>();
  for (const t of out) {
    if (!t.pivot) continue;
    const list = groups.get(t.pivot) ?? [];
    list.push(t);
    groups.set(t.pivot, list);
  }
  for (const members of groups.values()) {
    let minU = Infinity, minV = Infinity, maxU = -Infinity, maxV = -Infinity;
    for (const m of members) {
      const p = project(face, m.origin);
      minU = Math.min(minU, p.u); maxU = Math.max(maxU, p.u);
      minV = Math.min(minV, p.v); maxV = Math.max(maxV, p.v);
    }
    const pivotUv = { u: (minU + maxU) / 2, v: (minV + maxV) / 2 };
    for (const m of members) m.pivotUv = pivotUv;
  }
  return out;
}

/** Snaps a screen angle to 15° steps. */
export function snapAngle15(deg: number): number {
  return Math.round(deg / 15) * 15;
}

/**
 * Applies a screen-clockwise rotation `deltaDeg` (relative to the gesture
 * start, never incremental, so there is no drift) to a fixture.
 *
 * - `top`: exactly the classic behavior (yaw only; Shift snaps the absolute
 *   yaw of standalone fixtures and the shared delta of group members).
 * - other faces: orientation via `rotateInView` from the start angles;
 *   group members orbit their pivot in the face's (u, v) plane with their
 *   depth kept. Shift snaps the screen delta.
 */
export function applyFaceRotation(f: Fixture, t: FaceRotationTarget, face: ViewFace, deltaDeg: number, snap: boolean): void {
  if (face === 'top') {
    if (t.pivot) {
      // Group member: snap the shared delta so the group stays rigid.
      applyRotationDelta(f, t, snap ? snapAngle15(deltaDeg) : deltaDeg);
    } else {
      // Standalone fixture: snap its absolute angle.
      const r = t.rotation + deltaDeg;
      f.rotation = wrapDegrees(snap ? snapAngle15(r) : r);
    }
    return;
  }
  const delta = snap ? snapAngle15(deltaDeg) : deltaDeg;
  const angles = rotateInView({ rotation: t.rotation, tiltX: t.tiltX, rollZ: t.rollZ }, face, delta);
  f.rotation = wrapDegrees(angles.rotation);
  f.tiltX = angles.tiltX;
  f.rollZ = angles.rollZ;
  if (!t.pivotUv) return;
  const start = project(face, t.origin);
  const p = orbitPoint(start.u, start.v, { x: t.pivotUv.u, y: t.pivotUv.v }, delta);
  const next = unproject(face, p.x, p.y, t.origin);
  f.fixturePosition.x = next.x;
  f.fixturePosition.y = next.y;
  // Orbiting must not push a fixture below the floor.
  f.positionZ = Math.max(0, next.z);
}

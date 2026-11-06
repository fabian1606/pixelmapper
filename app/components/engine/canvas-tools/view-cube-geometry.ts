/**
 * CSS-3D geometry of the view cube (view faces plan, Phase 6).
 *
 * The cube's own frame is the world as seen in the `front` face: CSS x =
 * world x, CSS y (down) = −height, CSS z (toward the viewer) = world y (the
 * front of the stage). Each face is placed with a rotation plus
 * `translateZ(half)`; the whole cube is then turned by `rotateX(a) rotateY(b)`
 * so the current face points at the viewer with the same "up" the 2D canvas
 * uses in that face (e.g. in `top`, BACK sits above and FRONT below, as
 * v = y runs down the canvas). Every label therefore reads upright when its
 * face is current.
 *
 * A small screen-space tilt on top of that keeps neighbor faces visible at
 * an angle; it follows the pointer so the neighbor in the pointer's
 * direction leans into view and can be clicked (also the bottom face, which
 * a fixed tilt would never show from a side face).
 */
import type { ViewFace } from '~/utils/views/view-faces';

/** Upper-case face labels (UI strings are English). */
export const FACE_LABEL: Record<ViewFace, string> = {
  top: 'TOP',
  bottom: 'BOTTOM',
  front: 'FRONT',
  back: 'BACK',
  left: 'LEFT',
  right: 'RIGHT',
};

/** Rotation that places each face (before `translateZ(half)`) in the cube frame. */
export const FACE_PLACEMENT: Record<ViewFace, string> = {
  front: 'rotateY(0deg)',
  back: 'rotateY(180deg)',
  top: 'rotateX(90deg)',
  bottom: 'rotateX(-90deg)',
  right: 'rotateY(90deg)',
  left: 'rotateY(-90deg)',
};

/** Euler pair of the cube turn: `rotateX(x) rotateY(y)` (degrees). */
export interface CubeAngles {
  x: number;
  y: number;
}

/** Cube turn that brings each face to the viewer, upright. */
export const FACE_ROTATION: Record<ViewFace, CubeAngles> = {
  front: { x: 0, y: 0 },
  top: { x: -90, y: 0 },
  bottom: { x: 90, y: 0 },
  back: { x: 0, y: 180 },
  right: { x: 0, y: -90 },
  left: { x: 0, y: 90 },
};

/** Tilt at rest (no pointer): shows the neighbors above and to the right. */
export const REST_TILT: CubeAngles = { x: -18, y: -22 };

/** Strongest tilt while the pointer sits at the edge of the hover zone. */
export const MAX_TILT_DEG = 40;

/** Duration of the face change animation (ms). */
export const CUBE_TRANSITION_MS = 200;

/**
 * `target` shifted by whole turns so it lies closest to `prev`: the cube
 * then takes the short way round (e.g. RIGHT → BACK turns 90°, not 270°).
 */
export function nearestAngle(prev: number, target: number): number {
  const turns = Math.round((prev - target) / 360);
  return target + turns * 360;
}

/** The next cube turn for a face, continuing from the current turn. */
export function nextRotation(prev: CubeAngles, face: ViewFace): CubeAngles {
  const t = FACE_ROTATION[face];
  return { x: nearestAngle(prev.x, t.x), y: nearestAngle(prev.y, t.y) };
}

/**
 * Tilt toward the pointer. `dx` / `dy` are the pointer offsets from the cube
 * center (px), `half` the half size of the hover zone. Pointer above leans
 * the upper neighbor in (negative rotateX), pointer right the right one
 * (negative rotateY).
 */
export function pointerTilt(dx: number, dy: number, half: number): CubeAngles {
  const clamp = (v: number) => Math.max(-1, Math.min(1, v / half));
  const x = MAX_TILT_DEG * clamp(dy);
  const y = -MAX_TILT_DEG * clamp(dx);
  // No −0 in the CSS string.
  return { x: x || 0, y: y || 0 };
}

/** CSS transform of the cube: screen tilt applied after the face turn. */
export function cubeTransform(rot: CubeAngles, tilt: CubeAngles): string {
  return `rotateX(${tilt.x}deg) rotateY(${tilt.y}deg) rotateX(${rot.x}deg) rotateY(${rot.y}deg)`;
}

/** CSS transform of one face of a cube with the given half edge (px). */
export function faceTransform(face: ViewFace, half: number): string {
  return `${FACE_PLACEMENT[face]} translateZ(${half}px)`;
}

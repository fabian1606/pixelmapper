/**
 * Fixture geometry of the 2D editor canvas for a view face (view faces
 * plan, Phase 3). The rs-engine-canvas payload (`FixtureCanvasData`) gets:
 *
 * - `worldX` / `worldY`: the projected fixture origin (normalized canvas
 *   coordinates, u / v of `project`),
 * - `transform: [a, b, c, d]`: the projected fixture-local x and y axes in
 *   world pixels per local pixel (local (x, y) → (a·x + c·y, b·x + d·y)),
 * - `depth`: depth of the origin along the view direction (smaller = closer).
 *
 * In `top` without tilt / roll everything equals the classic 2D payload
 * (`transform` = `[cos, sin, −sin, cos]` of the yaw, depth = −height).
 */
import type { Vec2 } from '@pixelmapper/extension-api';
import type { Fixture } from '~/utils/engine/core/fixture';
import { WORLD_HEIGHT, WORLD_WIDTH } from '~/utils/engine/constants';
import { fixtureDirToWorld3, fixtureLocalToWorld3, fixtureOrigin3 } from '~/utils/geometry/fixture-world-3d';
import { kindToWorld } from '~/utils/kinds/kind-host';
import { project, projectDir, type ViewFace } from './view-faces';

/** 2×2 canvas matrix `[a, b, c, d]` (see module docs). */
export type CanvasTransform = [number, number, number, number];

/** The fixture fields the projection reads. */
type ProjectedFixture = Pick<Fixture, 'fixturePosition' | 'fixtureSize' | 'rotation' | 'tiltX' | 'rollZ' | 'positionZ'>;

/** True when the classic flat 2D math applies exactly (top, no tilt / roll). */
export function isFlatTop(f: Pick<Fixture, 'tiltX' | 'rollZ'>, face: ViewFace): boolean {
  return face === 'top' && !f.tiltX && !f.rollZ;
}

/** Projected fixture-local axes as a canvas matrix. */
export function canvasTransform(f: ProjectedFixture, face: ViewFace): CanvasTransform {
  if (isFlatTop(f, face)) {
    // Exactly the rotation the canvas used before view faces.
    const a = (f.rotation || 0) * (Math.PI / 180);
    const c = Math.cos(a);
    const s = Math.sin(a);
    return [c, s, -s, c];
  }
  const ux = projectDir(face, fixtureDirToWorld3(f, { x: 1, y: 0 }));
  const uy = projectDir(face, fixtureDirToWorld3(f, { x: 0, y: 1 }));
  return [ux.x * WORLD_WIDTH, ux.y * WORLD_HEIGHT, uy.x * WORLD_WIDTH, uy.y * WORLD_HEIGHT];
}

/** Projected origin (normalized canvas coordinates) and depth of a fixture. */
export function canvasOrigin(f: ProjectedFixture, face: ViewFace): { worldX: number; worldY: number; depth: number } {
  const p = project(face, fixtureOrigin3(f));
  return { worldX: p.u, worldY: p.v, depth: p.d };
}

/**
 * Maps a fixture-local point (world pixels, unrotated frame, e.g. a kind's
 * `offsetPx`) to canvas world pixels in a face. Flat top uses `kindToWorld`
 * so the payload stays bit-identical to the classic 2D canvas.
 */
export function localProjector(f: Fixture, face: ViewFace): (p: Vec2) => Vec2 {
  if (isFlatTop(f, face)) return (p: Vec2) => kindToWorld(f, p);
  return (p: Vec2) => {
    const q = project(face, fixtureLocalToWorld3(f, p));
    return { x: q.u * WORLD_WIDTH, y: q.v * WORLD_HEIGHT };
  };
}

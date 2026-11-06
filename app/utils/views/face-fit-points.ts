/**
 * Camera fit points of a view face (view faces plan, Phase 2 / F3).
 *
 * The 2D canvas draws the projection of the current face, so "fit all" must
 * frame the projected heads, not `fixturePosition`: in the side faces height
 * runs to negative v (floor at v = 0) and a vertical bar spans many pixels
 * although its origin is a single point.
 */
import type { Fixture } from '~/utils/engine/core/fixture';
import { beamWorld3, fixtureOrigin3, type OrientedFixture } from '~/utils/geometry/fixture-world-3d';
import { project, type ViewFace } from './view-faces';

/** The fixture fields the fit reads. */
export type FitFixture = OrientedFixture & Pick<Fixture, 'beams'>;

/** A point in world pixels, as `useCamera().fitAll` takes it. */
export interface FitPoint {
  wx: number;
  wy: number;
}

/**
 * World-pixel canvas points of every fixture in a face: all heads plus the
 * origin (a fixture without beams still counts).
 */
export function faceFitPoints(fixtures: readonly FitFixture[], face: ViewFace, worldW: number, worldH: number): FitPoint[] {
  const out: FitPoint[] = [];
  for (const f of fixtures) {
    const points = [fixtureOrigin3(f), ...f.beams.map(b => beamWorld3(f, b))];
    for (const p of points) {
      const q = project(face, p);
      out.push({ wx: q.u * worldW, wy: q.v * worldH });
    }
  }
  return out;
}

/**
 * Average canvas position (world pixels) of the fixture origins in a face
 * ("zoom to" a fixture or group); null without fixtures.
 */
export function faceCenter(fixtures: readonly Pick<Fixture, 'fixturePosition' | 'positionZ'>[], face: ViewFace, worldW: number, worldH: number): FitPoint | null {
  if (fixtures.length === 0) return null;
  let su = 0;
  let sv = 0;
  for (const f of fixtures) {
    const q = project(face, fixtureOrigin3(f));
    su += q.u;
    sv += q.v;
  }
  return { wx: (su / fixtures.length) * worldW, wy: (sv / fixtures.length) * worldH };
}

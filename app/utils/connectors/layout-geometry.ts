/**
 * Head positions for the layout packet (0x14), computed once per fixture.
 *
 * `beamWorld3(f, beam)` rebuilds the fixture's rotation matrix (three
 * sin/cos pairs and two matrix products) for every beam; at 333k heads that
 * dominated the layout build. `fixtureBeamPositions` computes the matrix
 * once per fixture and applies it with the exact operations of
 * `fixtureLocalToWorld3`, so every coordinate is bit-identical to
 * `beamWorld3` (asserted by layout-geometry.test.ts).
 */
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Vec3 } from '~/utils/geometry/fixture-world-3d';
import { beamLocalPx, fixtureMat3 } from '~/utils/geometry/fixture-world-3d';
import { WORLD_HEIGHT, WORLD_WIDTH } from '~/utils/engine/constants';

/** Positioner of one fixture: beam → normalized world position (as `beamWorld3`). */
export type BeamPositioner = (beam: Fixture['beams'][number]) => Vec3;

/**
 * Returns a positioner for the beams of `f` that shares one rotation matrix.
 * Mirrors `fixtureLocalToWorld3(f, beamLocalPx(f, beam).p, …up)` operation by
 * operation (same products, sums and divisions in the same order).
 */
export function fixtureBeamPositions(f: Fixture): BeamPositioner {
  const m = fixtureMat3(f);
  const z0 = Number.isFinite(f.positionZ) ? f.positionZ : 0;
  const px = f.fixturePosition.x;
  const py = f.fixturePosition.y;
  return (beam) => {
    const { p, up } = beamLocalPx(f, beam);
    // applyMat3(m, [p.x, up, p.y]) of fixture-world-3d.ts.
    const X = m[0] * p.x + m[1] * up + m[2] * p.y;
    const Y = m[3] * p.x + m[4] * up + m[5] * p.y;
    const Z = m[6] * p.x + m[7] * up + m[8] * p.y;
    return { x: px + X / WORLD_WIDTH, y: py + Z / WORLD_HEIGHT, z: z0 + Y / WORLD_WIDTH };
  };
}

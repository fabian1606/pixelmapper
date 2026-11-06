/**
 * When the 2D editor needs more than the top view (view faces plan, Phase 2).
 *
 * The view cube only appears when a view other than `top` adds something:
 * a fixture is tilted or rolled, heads sit at clearly different heights, or
 * an effect / modifier is bound to a non-top face (it must stay editable
 * even after its fixtures were turned back flat).
 */
import type { Fixture } from '~/utils/engine/core/fixture';
import { STAGE_SIZE_METERS } from '~/utils/engine/constants';
import { beamWorld3, fixtureOrigin3, isFixtureOriented, type OrientedFixture } from '~/utils/geometry/fixture-world-3d';
import { viewFaceOrDefault, type ViewFace } from './view-faces';

/** Height spread (meters) of all heads above which side views are offered. */
export const HEIGHT_SPREAD_THRESHOLD_M = 0.25;

/** The fixture fields the check reads. */
export type ViewSwitchFixture = OrientedFixture & Pick<Fixture, 'beams'>;

/** Height spread of all heads (and fixture origins) in normalized units. */
export function headHeightSpread(fixtures: readonly ViewSwitchFixture[]): number {
  let min = Infinity;
  let max = -Infinity;
  for (const f of fixtures) {
    const points = f.beams.length ? f.beams.map(b => beamWorld3(f, b)) : [fixtureOrigin3(f)];
    for (const p of points) {
      if (p.z < min) min = p.z;
      if (p.z > max) max = p.z;
    }
  }
  return max > min ? max - min : 0;
}

/**
 * True when the view cube should be shown. `boundViews` are the faces stored
 * on effects and modifier instances (`undefined` = top).
 */
export function needsViewSwitch(
  fixtures: readonly ViewSwitchFixture[],
  boundViews: Iterable<ViewFace | undefined> = [],
): boolean {
  for (const v of boundViews) if (viewFaceOrDefault(v) !== 'top') return true;
  if (fixtures.some(isFixtureOriented)) return true;
  return headHeightSpread(fixtures) * STAGE_SIZE_METERS > HEIGHT_SPREAD_THRESHOLD_M;
}

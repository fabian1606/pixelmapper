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

/** Height range of one fixture's heads, with the inputs it was computed from. */
interface HeightRange {
  positionZ: number;
  rotation: number;
  tiltX: number;
  rollZ: number;
  sizeX: number | undefined;
  sizeY: number | undefined;
  /** Beam list (replaced, never mutated in place, on every head edit). */
  beams: ViewSwitchFixture['beams'];
  min: number;
  max: number;
}

/**
 * Per-fixture height range, kept on the fixture object under a private
 * symbol (a WeakMap lookup per fixture costs more than the check itself at
 * 100k+ fixtures). Heights do not depend on the canvas position, so a drag
 * (every frame bumps the layout revision) reuses all of them instead of
 * transforming every head again.
 */
const RANGE = Symbol('heightRange');

/** A fixture with its cached range. */
type WithRange = ViewSwitchFixture & { [RANGE]?: HeightRange };

/** Lowest / highest head (or the origin without heads) of one fixture. */
function heightRange(f: WithRange): HeightRange {
  const cached = f[RANGE];
  if (cached && Object.is(cached.positionZ, f.positionZ) && Object.is(cached.rotation, f.rotation)
    && Object.is(cached.tiltX, f.tiltX) && Object.is(cached.rollZ, f.rollZ)
    && Object.is(cached.sizeX, f.fixtureSize?.x) && Object.is(cached.sizeY, f.fixtureSize?.y)
    && cached.beams === f.beams) return cached;
  let min = Infinity;
  let max = -Infinity;
  const points = f.beams.length ? f.beams.map(b => beamWorld3(f, b)) : [fixtureOrigin3(f)];
  for (const p of points) {
    if (p.z < min) min = p.z;
    if (p.z > max) max = p.z;
  }
  const range: HeightRange = {
    positionZ: f.positionZ, rotation: f.rotation, tiltX: f.tiltX, rollZ: f.rollZ,
    sizeX: f.fixtureSize?.x, sizeY: f.fixtureSize?.y, beams: f.beams, min, max,
  };
  f[RANGE] = range;
  return range;
}

/** Height spread of all heads (and fixture origins) in normalized units. */
export function headHeightSpread(fixtures: readonly ViewSwitchFixture[]): number {
  let min = Infinity;
  let max = -Infinity;
  for (const f of fixtures) {
    const r = heightRange(f);
    if (r.min < min) min = r.min;
    if (r.max > max) max = r.max;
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

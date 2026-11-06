/**
 * Fixtures as the pattern order sees them (plan §4.7): every beam is one
 * head, at the same world position the layout packet sends for its
 * channels (`beamWorldPx`), plus its offset in the fixture's own,
 * unrotated frame (for "heads in each fixture").
 */
import type { Fixture } from '~/utils/engine/core/fixture';
import { WORLD_HEIGHT, WORLD_WIDTH } from '~/utils/engine/constants';
import { beamWorldPx } from '~/utils/kinds/kind-host';
import type { PatternFixture, PatternHead } from './pattern-units';

/** Heads of a fixture in beam order (head index = beam index, as in the layout packet). */
function fixtureHeads(f: Fixture): PatternHead[] {
  const pos = f.fixturePosition;
  const a = -(f.rotation ?? 0) * (Math.PI / 180);
  const c = Math.cos(a);
  const s = Math.sin(a);
  return f.beams.map((beam) => {
    const p = beamWorldPx(f, beam);
    const x = p.x / WORLD_WIDTH;
    const y = p.y / WORLD_HEIGHT;
    const dx = x - pos.x;
    const dy = y - pos.y;
    return { x, y, lx: dx * c - dy * s, ly: dx * s + dy * c };
  });
}

/** A fixture with its heads (no beams = one head at its position). */
export function patternFixture(f: Fixture): PatternFixture {
  const heads = f.beams?.length ? fixtureHeads(f) : undefined;
  return { id: f.id, fixturePosition: f.fixturePosition, rotation: f.rotation ?? 0, heads };
}

/** Fixtures with their heads (same order). */
export function patternFixtures(fixtures: readonly Fixture[]): PatternFixture[] {
  return fixtures.map(patternFixture);
}

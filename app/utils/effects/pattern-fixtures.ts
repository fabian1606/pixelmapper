/**
 * Fixtures as the pattern order sees them (plan §4.7): every beam is one
 * head, at the same world position the layout packet sends for its
 * channels (`beamWorld3`), plus its offset in the fixture's own,
 * unrotated frame (for "heads in each fixture").
 *
 * View faces (plan Phase 5): an effect orders the heads as its face sees
 * them. `top` reads the heads' x/y and the fixture rotation; other faces
 * project the true 3D heads onto the face. There
 * the fixture frame is the face's canvas frame (rotation 0, offsets =
 * projected head − projected origin), so equal fixtures order equally.
 */
import type { Fixture } from '~/utils/engine/core/fixture';
import { beamWorld3, fixtureOrigin3 } from '~/utils/geometry/fixture-world-3d';
import { project, type ViewFace } from '~/utils/views/view-faces';
import type { PatternFixture, PatternHead } from './pattern-units';

/** Heads of a fixture in beam order (head index = beam index, as in the layout packet). */
function fixtureHeads(f: Fixture): PatternHead[] {
  const pos = f.fixturePosition;
  const a = -(f.rotation ?? 0) * (Math.PI / 180);
  const c = Math.cos(a);
  const s = Math.sin(a);
  return f.beams.map((beam) => {
    // Top view of the head's true 3D position, as in the layout packet.
    const { x, y } = beamWorld3(f, beam);
    const dx = x - pos.x;
    const dy = y - pos.y;
    return { x, y, lx: dx * c - dy * s, ly: dx * s + dy * c };
  });
}

/** A fixture projected onto a non-top face: canvas-aligned frame (rotation 0). */
function projectedFixture(f: Fixture, face: ViewFace): PatternFixture {
  const o = project(face, fixtureOrigin3(f));
  const heads = f.beams?.length
    ? f.beams.map((beam): PatternHead => {
        const p = project(face, beamWorld3(f, beam));
        return { x: p.u, y: p.v, lx: p.u - o.u, ly: p.v - o.v };
      })
    : undefined;
  return { id: f.id, fixturePosition: { x: o.u, y: o.v }, rotation: 0, heads };
}

/** A fixture with its heads (no beams = one head at its position), as `face` sees it. */
export function patternFixture(f: Fixture, face: ViewFace = 'top'): PatternFixture {
  if (face !== 'top') return projectedFixture(f, face);
  const heads = f.beams?.length ? fixtureHeads(f) : undefined;
  return { id: f.id, fixturePosition: f.fixturePosition, rotation: f.rotation ?? 0, heads };
}

/** Fixtures with their heads (same order), as `face` sees them (default: top). */
export function patternFixtures(fixtures: readonly Fixture[], face: ViewFace = 'top'): PatternFixture[] {
  return fixtures.map(f => patternFixture(f, face));
}

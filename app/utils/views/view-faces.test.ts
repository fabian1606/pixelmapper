// @vitest-environment node
/**
 * Tests for view face projections, the view-switch check and rotating a
 * fixture in a view.
 */
import { describe, expect, it } from 'vitest';
import { Fixture } from '~/utils/engine/core/fixture';
import { Beam } from '~/utils/engine/core/beam';
import { beamWorld3 } from '~/utils/geometry/fixture-world-3d';
import { project, projectDir, rotateInView, unproject, unprojectDelta, VIEW_FACES } from './view-faces';
import { needsViewSwitch } from './needs-view-switch';

const P = { x: 0.2, y: 0.7, z: 0.05 };

describe('project', () => {
  it('follows the face table', () => {
    expect(project('top', P)).toEqual({ u: 0.2, v: 0.7, d: -0.05 });
    expect(project('front', P)).toEqual({ u: 0.2, v: -0.05, d: -0.7 });
    const back = project('back', P);
    expect(back.u).toBeCloseTo(0.8, 12);
    expect(back.v).toBeCloseTo(-0.05, 12);
    const right = project('right', P);
    expect(right.u).toBeCloseTo(0.3, 12);
    expect(right.d).toBeCloseTo(-0.2, 12);
    expect(project('left', P).u).toBeCloseTo(0.7, 12);
    expect(project('bottom', P).v).toBeCloseTo(0.3, 12);
  });

  it('round-trips through unproject and keeps depth', () => {
    for (const face of VIEW_FACES) {
      const q = unproject(face, 0.4, -0.3, P);
      const pq = project(face, q);
      expect(pq.u).toBeCloseTo(0.4, 12);
      expect(pq.v).toBeCloseTo(-0.3, 12);
      expect(pq.d).toBeCloseTo(project(face, P).d, 12);
    }
  });

  it('maps canvas deltas onto world axes', () => {
    expect(unprojectDelta('front', 0.1, -0.2)).toEqual({ x: 0.1, y: 0, z: 0.2 });
    expect(projectDir('front', { x: 0, y: 0, z: 1 })).toEqual({ x: 0, y: -1 });
  });
});

/** A flat 4-head bar at (0.5, 0.5). */
function bar(rollZ = 0): Fixture {
  const f = new Fixture('bar');
  f.fixturePosition = { x: 0.5, y: 0.5 };
  f.fixtureSize = { x: 4, y: 1 };
  f.rollZ = rollZ;
  f.beams = Array.from({ length: 4 }, (_, i) => new Beam(`b${i}`, -0.375 + i * 0.25, 0));
  return f;
}

describe('needsViewSwitch', () => {
  it('stays hidden for flat layouts', () => {
    expect(needsViewSwitch([bar(), bar()])).toBe(false);
  });
  it('shows for oriented fixtures, height spread or bound faces', () => {
    expect(needsViewSwitch([bar(90)])).toBe(true);
    const high = bar();
    high.positionZ = 0.1;
    expect(needsViewSwitch([bar(), high])).toBe(true);
    expect(needsViewSwitch([bar()], ['top', undefined])).toBe(false);
    expect(needsViewSwitch([bar()], ['front'])).toBe(true);
  });
});

describe('rotateInView', () => {
  it('only changes yaw in the top view', () => {
    expect(rotateInView({ rotation: 10, tiltX: 5, rollZ: 0 }, 'top', 30)).toEqual({ rotation: 40, tiltX: 5, rollZ: 0 });
  });

  it('turns a flat bar upright in the front view', () => {
    const f = bar();
    const turned = Object.assign(bar(), rotateInView(f, 'front', -90));
    const pts = turned.beams.map(b => project('front', beamWorld3(turned, b)));
    // Screen-counterclockwise by 90°: heads that ran left→right now run bottom→top.
    for (const p of pts) expect(p.u).toBeCloseTo(0.5, 9);
    expect(pts[3]!.v).toBeLessThan(pts[0]!.v);
  });

  it('rotates clockwise on screen in every face', () => {
    for (const face of VIEW_FACES) {
      const f = bar();
      const turned = Object.assign(bar(), rotateInView(f, face, 90));
      const before = projectDir(face, { x: 1, y: 0, z: 0 });
      // Skip faces where the bar axis points at the camera.
      if (Math.hypot(before.x, before.y) < 0.5) continue;
      const a = project(face, beamWorld3(turned, turned.beams[0]!));
      const b = project(face, beamWorld3(turned, turned.beams[3]!));
      const a0 = project(face, beamWorld3(f, f.beams[0]!));
      const b0 = project(face, beamWorld3(f, f.beams[3]!));
      // Clockwise on a y-down screen: (dx, dy) → (−dy, dx).
      const d0 = { x: b0.u - a0.u, y: b0.v - a0.v };
      expect(b.u - a.u).toBeCloseTo(-d0.y, 9);
      expect(b.v - a.v).toBeCloseTo(d0.x, 9);
    }
  });
});

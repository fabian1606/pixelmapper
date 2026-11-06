/**
 * Editing in a view face (view faces plan, Phases 4 and 8): moving maps
 * the canvas delta back into the world, rotating turns about the axis that
 * points at the camera, and `top` stays the classic 2D behavior.
 */
import { describe, it, expect } from 'vitest';
import { Fixture } from '~/utils/engine/core/fixture';
import { collectRotationTargets } from '~/utils/engine/group-rotation';
import { WORLD_WIDTH, WORLD_HEIGHT } from '~/utils/engine/constants';
import { RotateFixtureCommand, type FixtureRotationSnapshot } from '../commands/rotate-fixture-command';
import { MoveFixtureCommand } from '../commands/move-fixture-command';
import {
  applyDragDelta,
  applyFaceRotation,
  dragWorldDelta,
  fixtureCanvasPoint,
  toFaceRotationTargets,
} from './view-face-edit';

/** A fixture at a normalized position and height. */
function fixture(id: string, x: number, y: number, z = 0): Fixture {
  const f = new Fixture(id);
  f.fixturePosition.x = x;
  f.fixturePosition.y = y;
  f.positionZ = z;
  return f;
}

const W = WORLD_WIDTH;
const H = WORLD_HEIGHT;

describe('drag in a face', () => {
  it('front: dragging right/up changes x and height, y stays', () => {
    const f = fixture('a', 0.5, 0.3, 0.1);
    const start = { x: 0.5, y: 0.3, z: 0.1 };
    // 300 px right, 150 px up on the canvas.
    const d = dragWorldDelta('front', 300, -150, W, H, 0.1);
    applyDragDelta(f, 'front', start, d);
    expect(f.fixturePosition.x).toBeCloseTo(0.6);
    expect(f.fixturePosition.y).toBe(0.3);
    expect(f.positionZ).toBeCloseTo(0.15);
  });

  it('front: the height clamps at the floor, rigid for the whole selection', () => {
    const d = dragWorldDelta('front', 0, 3000, W, H, 0.05);
    expect(d.z).toBeCloseTo(-0.05);
    const low = fixture('low', 0.5, 0.5, 0.05);
    const high = fixture('high', 0.6, 0.5, 0.2);
    applyDragDelta(low, 'front', { x: 0.5, y: 0.5, z: 0.05 }, d);
    applyDragDelta(high, 'front', { x: 0.6, y: 0.5, z: 0.2 }, d);
    expect(low.positionZ).toBeCloseTo(0);
    expect(high.positionZ).toBeCloseTo(0.15);
  });

  it('top: identical to the classic 2D move (height untouched)', () => {
    const f = fixture('a', 0.2, 0.4, 0.3);
    const d = dragWorldDelta('top', 150, 300, W, H, 0.3);
    applyDragDelta(f, 'top', { x: 0.2, y: 0.4, z: 0.3 }, d);
    expect(f.fixturePosition.x).toBeCloseTo((0.2 * W + 150) / W);
    expect(f.fixturePosition.y).toBeCloseTo((0.4 * H + 300) / H);
    expect(f.positionZ).toBe(0.3);
  });

  it('canvas point is the projection of the origin', () => {
    const f = fixture('a', 0.25, 0.5, 0.1);
    expect(fixtureCanvasPoint('top', f, W, H)).toEqual({ x: 0.25 * W, y: 0.5 * H });
    const p = fixtureCanvasPoint('front', f, W, H);
    expect(p.x).toBeCloseTo(0.25 * W);
    expect(p.y).toBeCloseTo(-0.1 * H);
  });

  it('a front move with height undoes back to the start height', () => {
    const f = fixture('a', 0.5, 0.3, 0.1);
    const cmd = new MoveFixtureCommand([f], [{ id: 'a', x: 0.5, y: 0.3, z: 0.1 }], [{ id: 'a', x: 0.6, y: 0.3, z: 0.2 }]);
    cmd.execute();
    expect(f.positionZ).toBe(0.2);
    cmd.undo();
    expect(f.positionZ).toBe(0.1);
    expect(f.fixturePosition.x).toBe(0.5);
  });
});

describe('rotation in a face', () => {
  it('top: standalone yaw rotation as before (Shift snaps the absolute angle)', () => {
    const f = fixture('a', 0.5, 0.5);
    f.rotation = 10;
    const [t] = toFaceRotationTargets(collectRotationTargets([f], new Set(['a'])), [f], 'top');
    applyFaceRotation(f, t!, 'top', 30, false);
    expect(f.rotation).toBe(40);
    expect(f.tiltX).toBe(0);
    expect(f.rollZ).toBe(0);
    applyFaceRotation(f, t!, 'top', 33, true);
    expect(f.rotation).toBe(45);
  });

  it('front: changes tilt/roll, and one undo step restores all angles', () => {
    const f = fixture('a', 0.5, 0.5, 0.2);
    const [t] = toFaceRotationTargets(collectRotationTargets([f], new Set(['a'])), [f], 'front');
    const before: FixtureRotationSnapshot[] = [{ id: 'a', rotation: 0, tiltX: 0, rollZ: 0 }];
    applyFaceRotation(f, t!, 'front', 90, false);
    // A quarter turn about the depth axis: the fixture leaves the floor plane.
    expect(Math.abs(f.tiltX) + Math.abs(f.rollZ)).toBeGreaterThan(1);
    const after: FixtureRotationSnapshot[] = [{ id: 'a', rotation: f.rotation, tiltX: f.tiltX, rollZ: f.rollZ }];
    const cmd = new RotateFixtureCommand([f], before, after);
    cmd.undo();
    expect(f.rotation).toBe(0);
    expect(f.tiltX).toBe(0);
    expect(f.rollZ).toBe(0);
    cmd.execute();
    expect(f.tiltX).toBe(after[0]!.tiltX);
    expect(f.rollZ).toBe(after[0]!.rollZ);
  });

  it('front: always from the start angles (no drift across moves)', () => {
    const f = fixture('a', 0.5, 0.5);
    const [t] = toFaceRotationTargets(collectRotationTargets([f], new Set(['a'])), [f], 'front');
    applyFaceRotation(f, t!, 'front', 40, false);
    applyFaceRotation(f, t!, 'front', 0, false);
    expect(f.rotation % 360).toBeCloseTo(0);
    expect(f.tiltX).toBeCloseTo(0);
    expect(f.rollZ).toBeCloseTo(0);
  });

  it('front: Shift snaps the screen delta', () => {
    const f = fixture('a', 0.5, 0.5);
    const g = fixture('b', 0.5, 0.5);
    const [t] = toFaceRotationTargets(collectRotationTargets([f], new Set(['a'])), [f], 'front');
    const [u] = toFaceRotationTargets(collectRotationTargets([g], new Set(['b'])), [g], 'front');
    applyFaceRotation(f, t!, 'front', 28, true);
    applyFaceRotation(g, { ...u!, id: 'b' }, 'front', 30, false);
    expect(f.tiltX).toBeCloseTo(g.tiltX);
    expect(f.rollZ).toBeCloseTo(g.rollZ);
    expect(f.rotation).toBeCloseTo(g.rotation);
  });

  it('front: a group orbits its pivot in the x/z plane, depth (y) kept', async () => {
    const { FixtureGroup } = await import('~/utils/engine/core/group');
    const a = fixture('a', 0.4, 0.3, 0.1);
    const b = fixture('b', 0.6, 0.3, 0.1);
    const group = new FixtureGroup('g', 'G');
    group.addChild(a as never);
    group.addChild(b as never);
    const targets = toFaceRotationTargets(collectRotationTargets([a, b], new Set(['g'])), [a, b], 'front');
    for (const t of targets) applyFaceRotation(t.id === 'a' ? a : b, t, 'front', 90, false);
    // Pivot (u, v) = (0.5, −0.1): a quarter turn clockwise on screen puts
    // a above the pivot and b below it (clamped at the floor).
    expect(a.fixturePosition.x).toBeCloseTo(0.5);
    expect(a.positionZ).toBeCloseTo(0.2);
    expect(b.fixturePosition.x).toBeCloseTo(0.5);
    expect(b.positionZ).toBeCloseTo(0);
    expect(a.fixturePosition.y).toBe(0.3);
    expect(b.fixturePosition.y).toBe(0.3);
  });

  it('top: a group orbits in the x/y plane exactly as before', async () => {
    const { FixtureGroup } = await import('~/utils/engine/core/group');
    const a = fixture('a', 0.4, 0.5);
    const b = fixture('b', 0.6, 0.5);
    const group = new FixtureGroup('g', 'G');
    group.addChild(a as never);
    group.addChild(b as never);
    const targets = toFaceRotationTargets(collectRotationTargets([a, b], new Set(['g'])), [a, b], 'top');
    for (const t of targets) applyFaceRotation(t.id === 'a' ? a : b, t, 'top', 90, false);
    expect(a.fixturePosition.x).toBeCloseTo(0.5);
    expect(a.fixturePosition.y).toBeCloseTo(0.4);
    expect(a.rotation).toBe(90);
    expect(a.tiltX).toBe(0);
    expect(a.positionZ).toBe(0);
  });
});

/**
 * `useSelection` in view faces: drags move in the face plane, rotations
 * record tilt/roll for undo, and repeated clicks cycle through overlaps.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { ref } from 'vue';
import { Fixture } from '~/utils/engine/core/fixture';
import { WORLD_WIDTH, WORLD_HEIGHT } from '~/utils/engine/constants';
import { useCanvasViewStore } from '~/stores/canvas-view-store';
import type { FixturePositionSnapshot } from '../commands/move-fixture-command';
import type { FixtureRotationSnapshot } from '../commands/rotate-fixture-command';
import { useSelection, type CanvasHitTester } from './use-selection';

// The real engine store spawns the effect worker; the gestures only need the sync hook.
vi.mock('~/stores/engine-store', () => ({ useEngineStore: () => ({ triggerCanvasSync() {} }) }));

/** A fixture at a normalized position and height. */
function fixture(id: string, x: number, y: number, z = 0): Fixture {
  const f = new Fixture(id);
  f.fixturePosition.x = x;
  f.fixturePosition.y = y;
  f.positionZ = z;
  return f;
}

/** Mouse event at a viewport point (rect at the origin). */
function mouse(x: number, y: number, extra: Partial<MouseEvent> = {}): MouseEvent {
  return { clientX: x, clientY: y, button: 0, shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, ...extra } as MouseEvent;
}

const RECT = { left: 0, top: 0 } as DOMRect;

/** Sets up `useSelection` with an identity camera (viewport px = world px) and a fake canvas. */
function setup(fixtures: Fixture[], canvas: Partial<CanvasHitTester>) {
  const moves: Array<{ before: FixturePositionSnapshot[]; after: FixturePositionSnapshot[] }> = [];
  const rotations: Array<{ before: FixtureRotationSnapshot[]; after: FixtureRotationSnapshot[] }> = [];
  const selected = ref<Set<string | number>>(new Set());
  const sel = useSelection(
    () => fixtures,
    () => WORLD_WIDTH,
    () => WORLD_HEIGHT,
    (vx, vy) => ({ x: vx, y: vy }),
    (before, after) => moves.push({ before, after }),
    (before, after) => rotations.push({ before, after }),
    selected,
    () => ({ hitTest: () => undefined, hitTestRotationZone: () => undefined, ...canvas }) as CanvasHitTester,
  );
  return { sel, moves, rotations, selected };
}

describe('useSelection in view faces', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('front drag changes x and height, not y; the snapshot carries z', () => {
    useCanvasViewStore().setFace('front');
    const f = fixture('a', 0.5, 0.3, 0.1);
    const { sel, moves } = setup([f], { hitTest: () => 'a' });
    sel.onViewportMouseDown(mouse(1500, -300), RECT);
    // Fine zoom (scale 1 = mid tier) snaps to 25 px; these deltas are multiples.
    sel.onMouseMove(mouse(1800, -450), RECT);
    sel.onMouseUp();
    expect(f.fixturePosition.x).toBeCloseTo(0.6);
    expect(f.fixturePosition.y).toBe(0.3);
    expect(f.positionZ).toBeCloseTo(0.15);
    expect(moves).toHaveLength(1);
    expect(moves[0]!.before[0]).toEqual({ id: 'a', x: 0.5, y: 0.3, z: 0.1 });
    expect(moves[0]!.after[0]!.z).toBeCloseTo(0.15);
  });

  it('top drag is unchanged (x/y only, no z in the snapshot)', () => {
    const f = fixture('a', 0.5, 0.3, 0.1);
    const { sel, moves } = setup([f], { hitTest: () => 'a' });
    sel.onViewportMouseDown(mouse(1500, 900), RECT);
    sel.onMouseMove(mouse(1800, 1200), RECT);
    sel.onMouseUp();
    expect(f.fixturePosition.x).toBeCloseTo(0.6);
    expect(f.fixturePosition.y).toBeCloseTo(0.4);
    expect(f.positionZ).toBe(0.1);
    expect(moves[0]!.before[0]).toEqual({ id: 'a', x: 0.5, y: 0.3 });
    expect(moves[0]!.after[0]!.z).toBeUndefined();
  });

  it('repeated clicks at one spot cycle through the hit stack', () => {
    const fixtures = [fixture('near', 0.5, 0.5), fixture('far', 0.5, 0.5)];
    const { sel, selected } = setup(fixtures, { hitTestStack: () => ['near', 'far'] });
    const order: string[] = [];
    for (let i = 0; i < 3; i++) {
      sel.onViewportMouseDown(mouse(100, 100), RECT);
      sel.onMouseUp();
      order.push([...selected.value].join(','));
    }
    expect(order).toEqual(['near', 'far', 'near']);
  });

  it('front rotation records tilt/roll for undo; top rotation records yaw only', () => {
    useCanvasViewStore().setFace('front');
    const f = fixture('a', 0.5, 0.5, 0.1);
    const { sel, rotations } = setup([f], { hitTestRotationZone: () => 'a' });
    // Pivot on canvas = (1500, −300); start right of it, end below it (+90° on screen).
    sel.onViewportMouseDown(mouse(1600, -300), RECT);
    sel.onMouseMove(mouse(1500, -200), RECT);
    sel.onMouseUp();
    expect(rotations).toHaveLength(1);
    expect(rotations[0]!.before[0]).toEqual({ id: 'a', rotation: 0, tiltX: 0, rollZ: 0 });
    const after = rotations[0]!.after[0]!;
    expect(Math.abs(after.tiltX!) + Math.abs(after.rollZ!)).toBeGreaterThan(1);

    setActivePinia(createPinia());
    const g = fixture('b', 0.5, 0.5);
    const top = setup([g], { hitTestRotationZone: () => 'b' });
    top.sel.onViewportMouseDown(mouse(1600, 1500), RECT);
    top.sel.onMouseMove(mouse(1500, 1600), RECT);
    top.sel.onMouseUp();
    expect(g.rotation).toBeCloseTo(90);
    expect(top.rotations[0]!.before[0]).toEqual({ id: 'b', rotation: 0 });
    expect(top.rotations[0]!.after[0]!.tiltX).toBeUndefined();
  });
});

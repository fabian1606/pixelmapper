/**
 * Selection frame in `useSelection`: the frame appears from two selected
 * fixtures, a bottom-handle drag squeezes the positions towards the top
 * (sizes untouched) and commits one move with the before / after positions.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { ref } from 'vue';
import { FixtureIndex } from '~/stores/engine-sync/fixture-index';
import { coveredFixtures, indexGroupsById } from '~/stores/engine-sync/selection-cover';
import { Fixture } from '~/utils/engine/core/fixture';
import { WORLD_HEIGHT, WORLD_WIDTH } from '~/utils/engine/constants';
import { useSelection, type CanvasHitTester } from '../composables/use-selection';
import type { FixturePositionSnapshot } from '../commands/move-fixture-command';

let live: Fixture[] = [];
const index = new FixtureIndex();
const fakeStore = {
  get flatFixtures() { return live; },
  layoutRevision: 0,
  getFixtureById: (id: string | number) => { index.update(live); return index.byId(id); },
  fixtureIndexOf: (f: Fixture) => { index.update(live); return index.indexOf(f); },
  triggerCanvasSync() {},
  coveredBy: (ids: ReadonlySet<string | number>) => { index.update(live); return coveredFixtures(ids, index, indexGroupsById(live)); },
};
vi.mock('~/stores/engine-store', () => ({ useEngineStore: () => fakeStore }));

/** A fixture at a normalized position. */
function fixture(id: string, x: number, y: number): Fixture {
  const f = new Fixture(id);
  f.fixturePosition.x = x;
  f.fixturePosition.y = y;
  return f;
}

/** Mouse event at a viewport point (identity camera, rect at the origin). */
function mouse(x: number, y: number): MouseEvent {
  return { clientX: x, clientY: y, button: 0, shiftKey: false, ctrlKey: false, metaKey: false, altKey: false } as MouseEvent;
}

describe('selection frame gesture', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('squeezes the selected positions towards the opposite edge and commits one move', () => {
    const a = fixture('a', 0.5, 0.1);
    const b = fixture('b', 0.5, 0.3);
    const c = fixture('c', 0.5, 0.5);
    const outside = fixture('x', 0.9, 0.9);
    live = [a, b, c, outside];
    const selected = ref<Set<string | number>>(new Set());
    const commits: { before: FixturePositionSnapshot[]; after: FixturePositionSnapshot[] }[] = [];
    const sel = useSelection(
      () => live, () => WORLD_WIDTH, () => WORLD_HEIGHT, (vx, vy) => ({ x: vx, y: vy }),
      (before, after) => commits.push({ before, after }), () => {}, selected,
      () => ({ hitTest: () => undefined, hitTestRotationZone: () => undefined }) as unknown as CanvasHitTester,
    );

    selected.value = new Set(['a']);
    expect(sel.selectionFrame.value).toBeNull();
    selected.value = new Set(['a', 'b', 'c']);
    const frame = sel.selectionFrame.value!;
    expect(frame.centres.minY).toBeCloseTo(0.1 * WORLD_HEIGHT);
    expect(frame.centres.maxY).toBeCloseTo(0.5 * WORLD_HEIGHT);

    // Bottom handle up by half the centre span: c 0.5 → 0.3, b 0.3 → 0.2, a stays.
    const sizeBefore = { ...c.fixtureSize };
    sel.onFrameHandleStart('s');
    const margin = frame.outer.maxY - frame.centres.maxY;
    sel.onMouseMove(mouse(0, 0.3 * WORLD_HEIGHT + margin), { left: 0, top: 0 } as DOMRect);
    expect(a.fixturePosition.y).toBeCloseTo(0.1);
    expect(b.fixturePosition.y).toBeCloseTo(0.2);
    expect(c.fixturePosition.y).toBeCloseTo(0.3);
    expect(c.fixturePosition.x).toBeCloseTo(0.5);
    expect(c.fixtureSize).toEqual(sizeBefore);
    expect(outside.fixturePosition.y).toBe(0.9);
    // The drawn frame follows the drag.
    expect(sel.selectionFrame.value!.outer.maxY).toBeCloseTo(0.3 * WORLD_HEIGHT + margin);

    sel.onMouseUp();
    expect(commits).toHaveLength(1);
    expect(commits[0]!.before.map(s => s.id)).toEqual(['a', 'b', 'c']);
    expect(commits[0]!.after.find(s => s.id === 'c')!.y).toBeCloseTo(0.3);
    expect(sel.interaction.value.type).toBe('idle');
  });
});

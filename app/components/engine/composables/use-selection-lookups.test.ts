/**
 * `useSelection` over the store's live fixture list: hit ids resolve through
 * the store index (string hit ids find number ids, first match), drags move
 * every fixture carrying a dragged id (as the per-move scan did, also after
 * the list array is replaced mid-drag), rotations resolve the LAST fixture
 * per id (as the per-move `Map` did).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { ref } from 'vue';
import { FixtureIndex } from '~/stores/engine-sync/fixture-index';
import { coveredFixtures, indexGroupsById } from '~/stores/engine-sync/selection-cover';
import { Fixture } from '~/utils/engine/core/fixture';
import { WORLD_HEIGHT, WORLD_WIDTH } from '~/utils/engine/constants';
import { useSelection, type CanvasHitTester } from './use-selection';

/** The live list the fake store serves (replaced by tests). */
let live: Fixture[] = [];
const index = new FixtureIndex();
const fakeStore = {
  get flatFixtures() { return live; },
  getFixtureById: (id: string | number) => { index.update(live); return index.byId(id); },
  fixtureIndexOf: (f: Fixture) => { index.update(live); return index.indexOf(f); },
  triggerCanvasSync() {},
  // The store's selection cover over the live list (the real implementation).
  coveredBy: (ids: ReadonlySet<string | number>) => { index.update(live); return coveredFixtures(ids, index, indexGroupsById(live)); },
};
vi.mock('~/stores/engine-store', () => ({ useEngineStore: () => fakeStore }));

/** A fixture at a normalized position. */
function fixture(id: string | number, x: number, y: number): Fixture {
  const f = new Fixture(id);
  f.fixturePosition.x = x;
  f.fixturePosition.y = y;
  return f;
}

/** Mouse event at a viewport point (rect at the origin). */
function mouse(x: number, y: number): MouseEvent {
  return { clientX: x, clientY: y, button: 0, shiftKey: false, ctrlKey: false, metaKey: false, altKey: false } as MouseEvent;
}

const RECT = { left: 0, top: 0 } as DOMRect;

/** `useSelection` over the live list with an identity camera and a fake canvas. */
function setup(canvas: Partial<CanvasHitTester>) {
  const selected = ref<Set<string | number>>(new Set());
  const sel = useSelection(
    () => live,
    () => WORLD_WIDTH,
    () => WORLD_HEIGHT,
    (vx, vy) => ({ x: vx, y: vy }),
    () => {},
    () => {},
    selected,
    () => ({ hitTest: () => undefined, hitTestRotationZone: () => undefined, ...canvas }) as CanvasHitTester,
  );
  return { sel, selected };
}

describe('useSelection lookups on the live list', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('a string hit id selects the first fixture whose String(id) matches', () => {
    const a = fixture(1, 0.5, 0.5);
    const b = fixture('1', 0.2, 0.2);
    live = [a, b];
    const { sel, selected } = setup({ hitTest: () => '1' });
    sel.onViewportMouseDown(mouse(10, 10), RECT);
    sel.onMouseUp();
    expect([...selected.value]).toEqual([1]);
  });

  it('a drag moves every fixture with a dragged id, also from a list replaced mid-drag', () => {
    const a = fixture('a', 0.5, 0.3);
    const twin = fixture('a', 0.1, 0.1);
    const other = fixture('b', 0.7, 0.7);
    live = [a, other, twin];
    const { sel } = setup({ hitTest: () => 'a' });
    sel.onViewportMouseDown(mouse(1500, 900), RECT);
    sel.onMouseMove(mouse(1800, 900), RECT);
    // Start origins are keyed by id (the twin's, recorded last): both move from it.
    expect(a.fixturePosition.x).toBeCloseTo(0.2);
    expect(twin.fixturePosition.x).toBeCloseTo(0.2);
    expect(other.fixturePosition.x).toBe(0.7);
    // A new array (tree change) with another fixture carrying the id.
    const late = fixture('a', 0.9, 0.9);
    live = [a, other, twin, late];
    sel.onMouseMove(mouse(2100, 900), RECT);
    expect(a.fixturePosition.x).toBeCloseTo(0.3);
    expect(late.fixturePosition.x).toBeCloseTo(0.3);
    expect(other.fixturePosition.x).toBe(0.7);
    sel.onMouseUp();
  });

  it('a rotation turns the LAST fixture per id', () => {
    const first = fixture('r', 0.5, 0.5);
    const last = fixture('r', 0.5, 0.5);
    live = [first, last];
    const { sel } = setup({ hitTestRotationZone: () => 'r' });
    sel.onViewportMouseDown(mouse(1600, 1500), RECT);
    sel.onMouseMove(mouse(1500, 1600), RECT);
    sel.onMouseUp();
    expect(last.rotation).toBeCloseTo(90);
    expect(first.rotation).toBe(0);
  });
});

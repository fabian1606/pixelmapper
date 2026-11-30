// @vitest-environment node
/**
 * Address grid cell logic: the indexed builder must produce exactly the cells
 * of the former per-universe filter implementation (kept here as reference),
 * plus conflict detection and the drag address computation.
 */
import { describe, expect, it } from 'vitest';
import {
  CELLS,
  buildUniverseCells,
  dragTargetLocal,
  gridUniverses,
  groupFixturesByUniverse,
  hasPatchConflict,
  type GridFixture,
} from './address-grid-cells';

/** Minimal fixture with the derived universe / local address of the real class. */
class TestFixture implements GridFixture {
  name: string;
  fixtureType = '';
  constructor(public id: string | number, public channels: GridFixture['channels'], public startAddress: number) {
    this.name = `F${id}`;
  }
  get universe() { return Math.floor((this.startAddress - 1) / 512) + 1; }
  get localAddress() { return ((this.startAddress - 1) % 512) + 1; }
}

/** Former `AddressGrid.buildCells` (filters all fixtures per universe) — reference only. */
function referenceBuildCells(all: TestFixture[], universe: number, perRow: number) {
  const fixtures = all.filter(f => f.universe === universe);
  const lookup = new Map<number, TestFixture>();
  const owners = new Map<number, number>();
  for (const f of fixtures) {
    for (let i = 0; i < f.channels.length; i++) {
      lookup.set(f.localAddress + i, f);
      owners.set(f.localAddress + i, (owners.get(f.localAddress + i) ?? 0) + 1);
    }
  }
  return Array.from({ length: CELLS }, (_, i) => {
    const localAddr = i + 1;
    const bufIdx = (universe - 1) * 512 + i;
    const fixture = lookup.get(localAddr) ?? null;
    const isFirstInFixture = fixture !== null && fixture.localAddress === localAddr;
    const isLastInFixture = fixture !== null && fixture.localAddress + fixture.channels.length - 1 === localAddr;
    const colInRow = i % perRow;
    const isLabelCell = fixture !== null && (isFirstInFixture || colInRow === 0);
    let labelSpan = 0;
    if (isLabelCell && fixture) {
      const fixtureEnd = fixture.localAddress + fixture.channels.length - 1;
      const rowEnd = localAddr + (perRow - colInRow) - 1;
      labelSpan = Math.min(fixtureEnd, rowEnd) - localAddr + 1;
    }
    return { localAddr, bufIdx, fixture, isFirstInFixture, isLastInFixture, isLabelCell, labelSpan, overlap: (owners.get(localAddr) ?? 0) > 1 };
  });
}

/** Former `AddressGrid.hasConflict` over all fixtures — reference only. */
function referenceHasConflict(all: TestFixture[], universe: number, localAddr: number, count: number, excludeId: string | number) {
  if (localAddr + count - 1 > 512) return true;
  return all.some(f =>
    f.universe === universe &&
    f.id !== excludeId &&
    localAddr <= f.localAddress + f.channels.length - 1 &&
    localAddr + count - 1 >= f.localAddress,
  );
}

/** Deterministic PRNG (mulberry32). */
function rng(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Random scene: overlaps, universe-spanning fixtures, odd sizes, mixed id types. */
function randomScene(seed: number, count: number, universes: number): TestFixture[] {
  const r = rng(seed);
  const out: TestFixture[] = [];
  for (let i = 0; i < count; i++) {
    const size = r() < 0.05 ? 1 + Math.floor(r() * 700) : 1 + Math.floor(r() * 24);
    const start = 1 + Math.floor(r() * universes * 512);
    out.push(new TestFixture(r() < 0.5 ? i : `f${i}`, Array.from({ length: size }, () => ({}) as never), start));
  }
  return out;
}

describe('buildUniverseCells', () => {
  it('matches the former per-universe filter for random scenes', () => {
    for (let seed = 1; seed <= 25; seed++) {
      const scene = randomScene(seed, 40 + seed * 20, 1 + (seed % 6));
      const byUniverse = groupFixturesByUniverse(scene);
      for (const perRow of [1, 7, 16, 32, 45, 512, 600]) {
        for (let u = 1; u <= 7; u++) {
          const got = buildUniverseCells(byUniverse.get(u) ?? [], u, perRow);
          const want = referenceBuildCells(scene, u, perRow);
          // Same fixture instance per cell; the rest compared as plain data.
          expect(got.every((c, i) => c.fixture === want[i]!.fixture)).toBe(true);
          expect(JSON.stringify(got.map(c => ({ ...c, fixture: null })))).toBe(JSON.stringify(want.map(c => ({ ...c, fixture: null }))));
        }
      }
    }
  });

  it('keeps scene order inside each universe (a later fixture wins a shared cell)', () => {
    const a = new TestFixture('a', [{}, {}, {}] as never, 10);
    const b = new TestFixture('b', [{}, {}] as never, 11);
    const cells = buildUniverseCells(groupFixturesByUniverse([a, b]).get(1)!, 1, 32);
    expect(cells[9]!.fixture).toBe(a);
    expect(cells[10]!.fixture).toBe(b);
    expect(cells[10]!.overlap).toBe(true);
    expect(cells[12]!.overlap).toBe(false);
  });
});

describe('gridUniverses', () => {
  it('lists used universes ascending, universe 1 for an empty scene, or the explicit list', () => {
    const scene = [new TestFixture(1, [], 2000), new TestFixture(2, [], 1), new TestFixture(3, [], 600)];
    expect(gridUniverses(groupFixturesByUniverse(scene))).toEqual([1, 2, 4]);
    expect(gridUniverses(new Map())).toEqual([1]);
    expect(gridUniverses(groupFixturesByUniverse(scene), [9, 3])).toEqual([3, 9]);
  });
});

describe('hasPatchConflict', () => {
  it('matches the former scan over all fixtures', () => {
    const r = rng(99);
    for (let seed = 1; seed <= 10; seed++) {
      const scene = randomScene(seed, 300, 4);
      const byUniverse = groupFixturesByUniverse(scene);
      for (let k = 0; k < 400; k++) {
        const u = 1 + Math.floor(r() * 4);
        const local = 1 + Math.floor(r() * 512);
        const count = 1 + Math.floor(r() * 40);
        const exclude = scene[Math.floor(r() * scene.length)]!.id;
        expect(hasPatchConflict(byUniverse.get(u) ?? [], local, count, exclude))
          .toBe(referenceHasConflict(scene, u, local, count, exclude));
      }
    }
  });

  it('flags the universe end and ignores the dragged fixture itself', () => {
    const f = new TestFixture(1, [{}, {}, {}] as never, 1);
    expect(hasPatchConflict([f], 510, 3, 99)).toBe(false);
    expect(hasPatchConflict([f], 511, 3, 99)).toBe(true);
    expect(hasPatchConflict([f], 2, 3, 99)).toBe(true);
    expect(hasPatchConflict([f], 2, 3, 1)).toBe(false);
  });
});

describe('dragTargetLocal', () => {
  it('maps the pointer to a clamped start address', () => {
    // 30 cells per row, 3-channel fixture.
    expect(dragTargetLocal(0, 0, 30, 3)).toBe(1);
    expect(dragTargetLocal(-50, -50, 30, 3)).toBe(1);
    expect(dragTargetLocal(33, 0, 30, 3)).toBe(2);
    expect(dragTargetLocal(5, 32, 30, 3)).toBe(31);
    // Past the right edge: last column of the row.
    expect(dragTargetLocal(5000, 0, 30, 3)).toBe(30);
    // Past the end: last start that still fits.
    expect(dragTargetLocal(0, 100000, 30, 3)).toBe(510);
    // Fixture larger than a universe: start 1.
    expect(dragTargetLocal(100, 100, 30, 600)).toBe(1);
  });
});

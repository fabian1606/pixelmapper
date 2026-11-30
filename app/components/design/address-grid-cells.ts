/**
 * Pure cell / patching logic of the raw-mode address grid (`AddressGrid.vue`).
 *
 * Kept free of Vue and the engine store so it scales independently of the
 * component: fixtures are indexed by universe once per scene change
 * (`groupFixturesByUniverse`, O(F)), and cells are only built for the
 * universes the grid actually renders (`buildUniverseCells`, O(fixtures in
 * that universe + 512)).
 */
import type { Fixture } from '~/utils/engine/core/fixture';

/** Width of one channel cell in px. */
export const CELL_W = 32;
/** Height of one channel cell in px. */
export const CELL_H = 32;
/** Channels per universe. */
export const CELLS = 512;

/** The fixture fields the grid reads (the real `Fixture` satisfies it). */
export type GridFixture = Pick<Fixture, 'id' | 'name' | 'channels' | 'startAddress' | 'universe' | 'localAddress' | 'fixtureType'>;

/** Static data of one channel cell (no live DMX values). */
export interface CellData<F extends GridFixture = Fixture> {
  localAddr: number;
  bufIdx: number;
  fixture: F | null;
  isFirstInFixture: boolean;
  isLastInFixture: boolean;
  isLabelCell: boolean;
  labelSpan: number;
  /** Two or more fixtures use this channel. */
  overlap: boolean;
}

/**
 * Fixtures grouped by their (start) universe, keeping the order of `fixtures`
 * inside each group — one pass over all fixtures.
 */
export function groupFixturesByUniverse<F extends GridFixture>(fixtures: readonly F[]): Map<number, F[]> {
  const byUniverse = new Map<number, F[]>();
  for (const f of fixtures) {
    const u = f.universe;
    const list = byUniverse.get(u);
    if (list) list.push(f);
    else byUniverse.set(u, [f]);
  }
  return byUniverse;
}

/**
 * Universes shown by the grid: the caller's list (embedded) or every universe
 * with fixtures, ascending; universe 1 when the scene is empty.
 */
export function gridUniverses(byUniverse: ReadonlyMap<number, unknown>, explicit?: readonly number[]): number[] {
  if (explicit) return [...explicit].sort((a, b) => a - b);
  const list = Array.from(byUniverse.keys()).sort((a, b) => a - b);
  return list.length === 0 ? [1] : list;
}

/**
 * The 512 cells of one universe. `fixtures` are the fixtures whose start
 * universe is `universe` (scene order: a later fixture wins a shared cell).
 */
export function buildUniverseCells<F extends GridFixture>(fixtures: readonly F[], universe: number, perRow: number): CellData<F>[] {
  const lookup = new Map<number, F>();
  const owners = new Map<number, number>();
  for (const f of fixtures) {
    const local = f.localAddress;
    for (let i = 0; i < f.channels.length; i++) {
      lookup.set(local + i, f);
      owners.set(local + i, (owners.get(local + i) ?? 0) + 1);
    }
  }

  const cells: CellData<F>[] = new Array(CELLS);
  for (let i = 0; i < CELLS; i++) {
    const localAddr = i + 1;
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
    cells[i] = {
      localAddr,
      bufIdx: (universe - 1) * CELLS + i,
      fixture,
      isFirstInFixture,
      isLastInFixture,
      isLabelCell,
      labelSpan,
      overlap: (owners.get(localAddr) ?? 0) > 1,
    };
  }
  return cells;
}

/**
 * True when placing `count` channels at `localAddr` would cross the universe
 * end or overlap another fixture of that universe (`excludeId` = the dragged
 * fixture). `fixturesInUniverse` = the fixtures whose start universe it is.
 */
export function hasPatchConflict(
  fixturesInUniverse: readonly GridFixture[],
  localAddr: number,
  count: number,
  excludeId: string | number,
): boolean {
  // Prevent placing a fixture that would extend beyond the 512 boundary of its universe
  if (localAddr + count - 1 > CELLS) return true;
  return fixturesInUniverse.some(f =>
    f.id !== excludeId &&
    localAddr <= f.localAddress + f.channels.length - 1 &&
    localAddr + count - 1 >= f.localAddress,
  );
}

/**
 * Local start address under the pointer while dragging a fixture of `count`
 * channels. `x`/`y` = pointer position relative to the strip's top-left minus
 * the grab offset inside the fixture.
 */
export function dragTargetLocal(x: number, y: number, perRow: number, count: number): number {
  const cx = Math.max(0, x);
  const cy = Math.max(0, y);
  const col = Math.min(Math.floor(cx / CELL_W), perRow - 1);
  const row = Math.floor(cy / CELL_H);
  const newStart = row * perRow + col + 1;
  const max = CELLS - count + 1;
  return Math.max(1, Math.min(max, newStart));
}

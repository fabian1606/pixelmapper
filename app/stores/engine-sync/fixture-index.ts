/**
 * Store-owned lookup index of the flat fixture list: id → fixture and
 * fixture → flat (layout) index, kept per list *content* — the engine store
 * re-creates the `flatFixtures` array on every tree trigger (each history
 * step), but the maps are only rebuilt when the fixtures or their order
 * actually changed (an element-wise pointer compare, ~1 ms at 333k).
 *
 * Same answers as the scans it replaces: `byId` gives the FIRST fixture
 * with an id (`Array.prototype.find`), `indexOf` the first position
 * (`Array.prototype.indexOf`; -1 when absent). Ids compare with
 * SameValueZero (`Map`), i.e. `===` for string / number ids.
 */
import type { Fixture } from '~/utils/engine/core/fixture';

/** See the file header. */
export class FixtureIndex {
  /** List the maps describe. */
  private list: readonly Fixture[] = [];
  private ids: Map<string | number, Fixture> | null = null;
  private positions: Map<Fixture, number> | null = null;
  private byString: Map<string, Fixture[]> | null = null;
  private lastIds: Map<string | number, number> | null = null;
  /** Bumped whenever the list content (fixtures or order) changed. */
  version = 0;

  /** Adopts `fixtures` (O(1) for the same array, O(n) compare otherwise). */
  update(fixtures: readonly Fixture[]): void {
    if (fixtures === this.list) return;
    const prev = this.list;
    let same = prev.length === fixtures.length;
    for (let i = 0; same && i < fixtures.length; i++) same = prev[i] === fixtures[i];
    this.list = fixtures;
    if (same) return;
    this.version++;
    this.ids = null;
    this.positions = null;
    this.byString = null;
    this.lastIds = null;
  }

  /** Drops the maps (a fixture id changed in place; the store calls it on patch changes). */
  invalidate(): void {
    this.version++;
    this.ids = null;
    this.positions = null;
    this.byString = null;
    this.lastIds = null;
  }

  /**
   * Flat index of the LAST fixture with `id` (a `Map` built from the list
   * in order, as the effects packet's lookup), or undefined.
   */
  lastIndexOfId(id: string | number): number | undefined {
    if (!this.lastIds) {
      const map = new Map<string | number, number>();
      const list = this.list;
      for (let i = 0; i < list.length; i++) map.set(list[i]!.id, i);
      this.lastIds = map;
    }
    return this.lastIds.get(id);
  }

  /** The list the index describes. */
  get fixtures(): readonly Fixture[] {
    return this.list;
  }

  /** The fixture at flat index `i`. */
  at(i: number): Fixture | undefined {
    return this.list[i];
  }

  /** Every fixture whose `String(id)` is `key`, in list order. */
  withId(key: string): readonly Fixture[] {
    if (!this.byString) {
      const map = new Map<string, Fixture[]>();
      for (const f of this.list) {
        const k = String(f.id);
        const at = map.get(k);
        if (at) at.push(f);
        else map.set(k, [f]);
      }
      this.byString = map;
    }
    return this.byString.get(key) ?? [];
  }

  /** The first fixture with `id`, or undefined. */
  byId(id: string | number): Fixture | undefined {
    if (!this.ids) {
      const map = new Map<string | number, Fixture>();
      for (const f of this.list) if (!map.has(f.id)) map.set(f.id, f);
      this.ids = map;
    }
    return this.ids.get(id);
  }

  /** Flat (layout) index of `f`, or -1. */
  indexOf(f: Fixture): number {
    if (!this.positions) {
      const map = new Map<Fixture, number>();
      const list = this.list;
      for (let i = 0; i < list.length; i++) if (!map.has(list[i]!)) map.set(list[i]!, i);
      this.positions = map;
    }
    return this.positions.get(f) ?? -1;
  }

  /** Flat index of the first fixture with `id`, or -1. */
  indexOfId(id: string | number): number {
    const f = this.byId(id);
    return f ? this.indexOf(f) : -1;
  }
}

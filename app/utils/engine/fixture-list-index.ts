/**
 * A derived index of the store's flat fixture list (e.g. fixtures by
 * universe) kept across list arrays. The store's list is a new array after
 * every scene change (each history step), but such an index only changes
 * when fixtures were added, removed or reordered (`listVersion`) or a
 * changed fixture (`changed`, from the store's change feed; null = unknown)
 * now has another key (the value the index files it under, e.g. its
 * universe). Otherwise the index built before is returned, so a history
 * step costs the changed fixtures instead of a pass over the project.
 *
 * The index is rebuilt in full whenever it may differ, so its content is
 * always exactly `build(list)`.
 */
import type { Fixture } from './core/fixture';

/** See the file header. */
export class FixtureListIndex<F extends Pick<Fixture, 'channels' | 'startAddress'>, V> {
  /** Key each fixture was filed under at the last build (own symbol per index). */
  private readonly filed = Symbol('filedKey');
  private value: V | null = null;
  private version = -1;
  /** Full builds so far (tests, diagnostics). */
  builds = 0;

  constructor(
    private readonly build: (list: readonly F[]) => V,
    private readonly keyOf: (f: F) => number,
  ) {}

  /** The index of `list` (see the file header). */
  get(list: readonly F[], listVersion: number, changed: Iterable<F> | null): V {
    const filed = this.filed;
    let valid = this.value !== null && listVersion === this.version && changed !== null;
    if (valid) {
      for (const f of changed!) {
        const key = (f as unknown as Record<symbol, number | undefined>)[filed];
        if (key === undefined || key !== this.keyOf(f)) { valid = false; break; }
      }
    }
    if (!valid) {
      this.builds++;
      this.value = this.build(list);
      for (const f of list) (f as unknown as Record<symbol, number | undefined>)[filed] = this.keyOf(f);
      this.version = listVersion;
    }
    return this.value as V;
  }
}

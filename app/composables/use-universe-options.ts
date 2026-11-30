/**
 * Universe lists for the connections page (overview chips, output `<select>`s).
 *
 * Derived once per change of the engine store's `usedUniverses` /
 * `totalUniverses` with O(1) "used" lookups, instead of an
 * `usedUniverses.includes(u)` per universe and per output (O(U²)).
 * Candidate for the engine store (a `usedUniverseSet` there would serve all
 * consumers).
 */
import { computed, type ComputedRef } from 'vue';
import { storeToRefs } from 'pinia';
import { useEngineStore } from '~/stores/engine-store';

/** One universe entry: number, whether fixtures use it, and the option text. */
export interface UniverseOption {
  universe: number;
  used: boolean;
  /** `U<n>` plus ` (unused)` for universes without fixtures. */
  label: string;
}

/** Builds the entries 1…max(total, 1). */
export function buildUniverseOptions(used: ReadonlySet<number>, total: number): UniverseOption[] {
  const count = Math.max(total, 1);
  const options: UniverseOption[] = new Array(count);
  for (let u = 1; u <= count; u++) {
    const isUsed = used.has(u);
    options[u - 1] = { universe: u, used: isUsed, label: `U${u}${isUsed ? '' : ' (unused)'}` };
  }
  return options;
}

/** Reactive universe entries plus the set of used universes. */
export function useUniverseOptions(): {
  usedUniverseSet: ComputedRef<Set<number>>;
  universeOptions: ComputedRef<UniverseOption[]>;
} {
  const { usedUniverses, totalUniverses } = storeToRefs(useEngineStore());
  const usedUniverseSet = computed(() => new Set(usedUniverses.value));
  const universeOptions = computed(() => buildUniverseOptions(usedUniverseSet.value, totalUniverses.value));
  return { usedUniverseSet, universeOptions };
}

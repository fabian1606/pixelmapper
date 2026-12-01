/**
 * Universe lists for the connections page (overview chips, output `<select>`s).
 *
 * Derived once per change of the engine store's `usedUniverseSet` /
 * `totalUniverses` with O(1) "used" lookups (the store's set), instead of an
 * `usedUniverses.includes(u)` per universe and per output (O(U²)).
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
  const store = useEngineStore();
  const { totalUniverses } = storeToRefs(store);
  // The store's set (computed there once per fixture list / layout change).
  const usedUniverseSet = computed(() => store.usedUniverseSet);
  const universeOptions = computed(() => buildUniverseOptions(usedUniverseSet.value, totalUniverses.value));
  return { usedUniverseSet, universeOptions };
}

/**
 * Sidebar groups for the pattern order "Groups" (plan §4.6): the scene tree
 * in sidebar order as `PatternGroup`s, same source as the effects packet.
 */
import { computed, type ComputedRef } from 'vue';
import { storeToRefs } from 'pinia';
import { useEngineStore } from '~/stores/engine-store';
import { sidebarPatternGroups, type PatternGroup } from '~/utils/effects/pattern';

/** Reactive sidebar pattern groups. */
export function usePatternGroups(): ComputedRef<PatternGroup[]> {
  const { sceneNodes } = storeToRefs(useEngineStore());
  return computed(() => sidebarPatternGroups(sceneNodes.value));
}

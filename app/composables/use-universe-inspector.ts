import { useEngineStore } from '~/stores/engine-store';
import {
  buildUniverseChannelGroups,
  indexFixturesByTouchedUniverse,
  touchedRange,
  type ChannelGroup,
} from '~/components/design/universe-channel-groups';
import type { ChangeCursor } from '~/stores/engine-sync/change-feed';
import type { Fixture } from '~/utils/engine/core/fixture';
import { FixtureListIndex } from '~/utils/engine/fixture-list-index';

/** Fixtures by touched universe, kept across scene changes (one per engine store, with its change cursor). */
const indexByStore = new WeakMap<object, { index: FixtureListIndex<Fixture, Map<number, Fixture[]>>; changes: ChangeCursor }>();

export type { ChannelInfo, ChannelGroup } from '~/components/design/universe-channel-groups';

export function useUniverseInspector() {
  const engineStore = useEngineStore();

  /**
   * Build a flat 512-element channel map for a given universe,
   * then group contiguous assigned/unassigned runs. Only the fixtures whose
   * channels touch the universe are visited (cached index per scene change).
   */
  function buildChannelGroups(universe: number): ChannelGroup[] {
    let shared = indexByStore.get(engineStore);
    if (!shared) {
      shared = {
        index: new FixtureListIndex<Fixture, Map<number, Fixture[]>>(list => indexFixturesByTouchedUniverse(list), touchedRange),
        changes: engineStore.subscribeModelChanges(),
      };
      indexByStore.set(engineStore, shared);
    }
    // Reading the list tracks every scene change, as before.
    const list = engineStore.flatFixtures;
    const touching = shared.index.get(list, engineStore.fixtureListVersion(), shared.changes.take()).get(universe) ?? [];
    return buildUniverseChannelGroups(touching, universe);
  }

  /** Get the live display value from the mixed output buffer (all layers combined). */
  function getLiveValue(bufferIndex: number): number {
    const buf = engineStore.getOutputBuffer();
    return bufferIndex < buf.length ? buf[bufferIndex]! : 0;
  }

  function setOverride(bufferIndex: number, value: number) {
    engineStore.setOverride(bufferIndex, value);
  }

  function clearOverride(bufferIndex: number) {
    engineStore.clearOverride(bufferIndex);
  }

  function clearUniverseOverrides(universe: number) {
    engineStore.clearUniverseOverrides(universe);
  }

  function isOverridden(bufferIndex: number): boolean {
    return engineStore.overrideMap?.has(bufferIndex) ?? false;
  }

  return {
    buildChannelGroups,
    getLiveValue,
    setOverride,
    clearOverride,
    clearUniverseOverrides,
    isOverridden,
  };
}

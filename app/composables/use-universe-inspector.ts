import { useEngineStore } from '~/stores/engine-store';
import {
  buildUniverseChannelGroups,
  fixturesByTouchedUniverse,
  type ChannelGroup,
} from '~/components/design/universe-channel-groups';

export type { ChannelInfo, ChannelGroup } from '~/components/design/universe-channel-groups';

export function useUniverseInspector() {
  const engineStore = useEngineStore();

  /**
   * Build a flat 512-element channel map for a given universe,
   * then group contiguous assigned/unassigned runs. Only the fixtures whose
   * channels touch the universe are visited (cached index per scene change).
   */
  function buildChannelGroups(universe: number): ChannelGroup[] {
    const touching = fixturesByTouchedUniverse(engineStore.flatFixtures).get(universe) ?? [];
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

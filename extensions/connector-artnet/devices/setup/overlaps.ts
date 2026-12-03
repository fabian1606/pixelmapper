/**
 * Overlap count of the Patch tab ("Set up devices"): which fixtures share
 * a channel with another fixture of their universe. The grid itself is the
 * app's raw-mode address grid (host view `addressGrid`), which marks the
 * overlapping channels. Pure.
 */
import type { FixtureId } from '@pixelmapper/extension-api';
import { UNIVERSE_SIZE } from '../link';

/** One fixture's channels in its universe. */
export interface ChannelSpan {
  id: FixtureId;
  universe: number;
  /** 1-based address in the universe. */
  localAddress: number;
  channelCount: number;
}

/** Ids of the fixtures that share at least one channel with another fixture of the same universe. */
export function overlappingIds(spans: readonly ChannelSpan[]): Set<FixtureId> {
  const owners = new Map<string, FixtureId[]>();
  for (const s of spans) {
    for (let a = s.localAddress; a < s.localAddress + s.channelCount && a <= UNIVERSE_SIZE; a++) {
      const key = `${s.universe}:${a}`;
      owners.set(key, [...(owners.get(key) ?? []), s.id]);
    }
  }
  const ids = new Set<FixtureId>();
  for (const list of owners.values()) if (list.length > 1) list.forEach(id => ids.add(id));
  return ids;
}

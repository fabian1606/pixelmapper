/**
 * Channel map of one universe for the fader panel (`UniversePanel.vue` via
 * `useUniverseInspector`): 512 channel infos grouped into contiguous runs per
 * fixture / unassigned.
 *
 * Scales with the project: fixtures are indexed once per scene change by the
 * universes their channels touch (`fixturesByTouchedUniverse`, shared by all
 * panels through a cache keyed by the fixture list), and a universe's map is
 * built only from the fixtures touching it.
 */
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Channel } from '~/utils/engine/core/channel';

export interface ChannelInfo {
  dmxAddress: number;    // 1-based, global
  localAddress: number;  // 1-based within universe
  bufferIndex: number;   // (universe-1)*512 + (localAddress-1)
  fixture: Fixture | null;
  channel: Channel | null;
  isAssigned: boolean;
}

export interface ChannelGroup {
  label: string;         // Fixture name or "Unbelegt"
  isAssigned: boolean;
  channels: ChannelInfo[];
}

/** The fixture fields the channel map reads. */
type MapFixture = Pick<Fixture, 'id' | 'name' | 'startAddress' | 'channels'>;

/** Universe of a 1-based global DMX address. */
function universeOf(address: number): number {
  return Math.floor((address - 1) / 512) + 1;
}

/**
 * Fixtures by every universe one of their channels addresses (scene order kept
 * inside each list, so "later fixture wins a shared channel" stays as before).
 */
export function indexFixturesByTouchedUniverse<F extends MapFixture>(fixtures: readonly F[]): Map<number, F[]> {
  const index = new Map<number, F[]>();
  for (const fixture of fixtures) {
    const channels = fixture.channels;
    if (channels.length === 0) continue;
    let min = Infinity;
    let max = -Infinity;
    for (const ch of channels) {
      if (ch.addressOffset < min) min = ch.addressOffset;
      if (ch.addressOffset > max) max = ch.addressOffset;
    }
    const first = universeOf(fixture.startAddress + min);
    const last = universeOf(fixture.startAddress + max);
    for (let u = first; u <= last; u++) {
      const list = index.get(u);
      if (list) list.push(fixture);
      else index.set(u, [fixture]);
    }
  }
  return index;
}

/** Index cache per fixture list (the store's `flatFixtures` is a new array after every scene change). */
const indexCache = new WeakMap<readonly MapFixture[], Map<number, MapFixture[]>>();

/** Shared, cached `indexFixturesByTouchedUniverse` of a fixture list. */
export function fixturesByTouchedUniverse<F extends MapFixture>(fixtures: readonly F[]): Map<number, F[]> {
  let index = indexCache.get(fixtures);
  if (!index) {
    index = indexFixturesByTouchedUniverse(fixtures);
    indexCache.set(fixtures, index);
  }
  return index as Map<number, F[]>;
}

/** Packed first / last touched universe of a fixture (`first * 2^20 + last`, -1 = no channels). */
export function touchedRange(fixture: MapFixture): number {
  const channels = fixture.channels;
  if (channels.length === 0) return -1;
  let min = Infinity;
  let max = -Infinity;
  for (const ch of channels) {
    if (ch.addressOffset < min) min = ch.addressOffset;
    if (ch.addressOffset > max) max = ch.addressOffset;
  }
  return universeOf(fixture.startAddress + min) * 1048576 + universeOf(fixture.startAddress + max);
}

/**
 * Build a flat 512-element channel map for a universe from the fixtures
 * touching it, then group contiguous assigned/unassigned runs.
 */
export function buildUniverseChannelGroups(fixtures: readonly MapFixture[], universe: number): ChannelGroup[] {
  // Reverse lookup: global dmxAddress (1-based) → { fixture, channel }
  const lookup = new Map<number, { fixture: Fixture; channel: Channel }>();
  for (const fixture of fixtures) {
    for (const ch of fixture.channels) {
      const addr = fixture.startAddress + ch.addressOffset;
      lookup.set(addr, { fixture: fixture as Fixture, channel: ch });
    }
  }

  // Build 512-element flat array for this universe
  const universeStart = (universe - 1) * 512 + 1; // first global dmxAddress in universe
  const infos: ChannelInfo[] = Array.from({ length: 512 }, (_, i) => {
    const dmxAddress = universeStart + i;
    const localAddress = i + 1;
    const bufferIndex = (universe - 1) * 512 + i;
    const entry = lookup.get(dmxAddress) ?? null;
    return {
      dmxAddress,
      localAddress,
      bufferIndex,
      fixture: entry?.fixture ?? null,
      channel: entry?.channel ?? null,
      isAssigned: entry !== null,
    };
  });

  // Group contiguous runs by fixture (or unassigned)
  const groups: ChannelGroup[] = [];
  let i = 0;
  while (i < infos.length) {
    const info = infos[i]!;
    const currentFixtureId = info.fixture?.id ?? null;
    const isAssigned = info.isAssigned;

    // Find end of this run
    let j = i + 1;
    while (j < infos.length) {
      const next = infos[j]!;
      if (next.isAssigned !== isAssigned) break;
      if (isAssigned && next.fixture?.id !== currentFixtureId) break;
      j++;
    }

    groups.push({
      label: isAssigned ? (info.fixture!.name || `Fixture ${info.fixture!.id}`) : 'Unbelegt',
      isAssigned,
      channels: infos.slice(i, j),
    });
    i = j;
  }

  return groups;
}

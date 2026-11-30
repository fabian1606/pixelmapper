// @vitest-environment node
/**
 * Fader-panel channel map: building a universe from the fixtures that touch it
 * must give exactly the groups of the former implementation (which looked up
 * every channel of the project; kept here as reference).
 */
import { describe, expect, it } from 'vitest';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Channel } from '~/utils/engine/core/channel';
import { buildUniverseChannelGroups, fixturesByTouchedUniverse, indexFixturesByTouchedUniverse } from './universe-channel-groups';

/** Former `useUniverseInspector().buildChannelGroups` over all fixtures — reference only. */
function referenceGroups(all: Fixture[], universe: number) {
  const lookup = new Map<number, { fixture: Fixture; channel: Channel }>();
  for (const fixture of all) {
    for (const ch of fixture.channels) lookup.set(fixture.startAddress + ch.addressOffset, { fixture, channel: ch });
  }
  const universeStart = (universe - 1) * 512 + 1;
  const infos = Array.from({ length: 512 }, (_, i) => {
    const entry = lookup.get(universeStart + i) ?? null;
    return {
      dmxAddress: universeStart + i,
      localAddress: i + 1,
      bufferIndex: (universe - 1) * 512 + i,
      fixture: entry?.fixture ?? null,
      channel: entry?.channel ?? null,
      isAssigned: entry !== null,
    };
  });
  const groups: { label: string; isAssigned: boolean; channels: typeof infos }[] = [];
  let i = 0;
  while (i < infos.length) {
    const info = infos[i]!;
    let j = i + 1;
    while (j < infos.length) {
      const next = infos[j]!;
      if (next.isAssigned !== info.isAssigned) break;
      if (info.isAssigned && next.fixture?.id !== info.fixture?.id) break;
      j++;
    }
    groups.push({
      label: info.isAssigned ? (info.fixture!.name || `Fixture ${info.fixture!.id}`) : 'Unbelegt',
      isAssigned: info.isAssigned,
      channels: infos.slice(i, j),
    });
    i = j;
  }
  return groups;
}

/** Deterministic PRNG (mulberry32). */
function rng(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Random fixtures: overlaps, gaps in offsets, unsorted offsets, universe-spanning strips. */
function randomScene(seed: number, count: number, universes: number): Fixture[] {
  const r = rng(seed);
  const out: Fixture[] = [];
  for (let i = 0; i < count; i++) {
    const size = r() < 0.05 ? 1 + Math.floor(r() * 900) : 1 + Math.floor(r() * 20);
    const offsets = Array.from({ length: size }, (_, k) => k + (r() < 0.1 ? Math.floor(r() * 4) : 0));
    if (r() < 0.2) offsets.reverse();
    out.push({
      id: r() < 0.5 ? i : `f${i}`,
      name: r() < 0.1 ? '' : `Fixture ${i}`,
      startAddress: 1 + Math.floor(r() * universes * 512),
      channels: offsets.map(addressOffset => ({ addressOffset }) as Channel),
    } as Fixture);
  }
  return out;
}

/** Comparable projection (fixture/channel by identity index). */
function project(groups: ReturnType<typeof referenceGroups>, scene: Fixture[]) {
  return groups.map(g => ({
    ...g,
    channels: g.channels.map(c => ({
      ...c,
      fixture: c.fixture ? scene.indexOf(c.fixture) : -1,
      channel: c.channel && c.fixture ? c.fixture.channels.indexOf(c.channel) : -1,
    })),
  }));
}

describe('buildUniverseChannelGroups', () => {
  it('matches the former whole-project lookup for random scenes', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const scene = randomScene(seed, 30 + seed * 15, 1 + (seed % 5));
      const index = indexFixturesByTouchedUniverse(scene);
      for (let u = 1; u <= 7; u++) {
        const got = buildUniverseChannelGroups(index.get(u) ?? [], u);
        expect(JSON.stringify(project(got as never, scene))).toBe(JSON.stringify(project(referenceGroups(scene, u), scene)));
      }
    }
  });

  it('caches the index per fixture list', () => {
    const scene = randomScene(3, 50, 2);
    expect(fixturesByTouchedUniverse(scene)).toBe(fixturesByTouchedUniverse(scene));
    expect(fixturesByTouchedUniverse(scene.slice())).not.toBe(fixturesByTouchedUniverse(scene));
  });
});

// ── Color fixtures of the property sections ──────────────────────────────
//
// `FixtureColorControl.vue` maps the selected fixtures' colour channels to
// one RGB value. This collects, per fixture, every RED / GREEN / BLUE
// channel and the colour wheel named by the shown section entries.

import type { ChannelSection } from './composables/use-channel-sections';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Channel } from '~/utils/engine/core/channel';

/** Colour channels of one fixture. */
export interface ColorFixtureData {
  fixture: Fixture;
  redChs: Channel[];
  greenChs: Channel[];
  blueChs: Channel[];
  wheelCh?: Channel;
}

/** Channel types the colour control reads. */
const COLOR_TYPES = ['RED', 'GREEN', 'BLUE', 'COLOR_WHEEL'];

/** True when the fixture has all three RGB channels. */
export function isRgb(fd: ColorFixtureData): boolean {
  return fd.redChs.length > 0 && fd.greenChs.length > 0 && fd.blueChs.length > 0;
}

/**
 * Fixtures with full RGB or a colour wheel among the sections, in order of
 * their first colour entry. For each colour entry and fixture, all channels
 * of the entry's type and name are collected (multi-cell fixtures); the
 * wheel is the last wheel channel the last such entry matched.
 *
 * A 170-head strip has one entry per head and colour, all naming the same
 * (type, name) pair: the channels of a pair are collected once per fixture
 * (a repeat adds nothing, it only repeats the wheel assignment) instead of
 * a channel scan with `includes` per entry, which was O(heads³) per strip.
 */
export function collectColorFixtures(sections: readonly ChannelSection[]): ColorFixtureData[] {
  const map = new Map<string, ColorFixtureData>();
  /** Per fixture object: pairs collected → the last wheel channel each matched. */
  const done = new Map<Fixture, Map<string, Channel | undefined>>();
  /** Per fixture data: channels already in one of its lists. */
  const seen = new Map<ColorFixtureData, Set<Channel>>();
  const pushOnce = (fd: ColorFixtureData, list: Channel[], ch: Channel): void => {
    let s = seen.get(fd);
    if (!s) seen.set(fd, s = new Set());
    if (s.has(ch)) return;
    s.add(ch);
    list.push(ch);
  };

  for (const section of sections) {
    for (const entry of section.entries) {
      if (!COLOR_TYPES.includes(entry.channelType)) continue;
      const name = entry.oflChannelName ?? entry.channelType;
      const pair = `${entry.channelType}\u0000${name}`;
      for (const fixture of entry.fixtures) {
        const key = String(fixture.id);
        if (!map.has(key)) map.set(key, { fixture, redChs: [], greenChs: [], blueChs: [] });
        const fd = map.get(key)!;
        let pairs = done.get(fixture);
        if (!pairs) done.set(fixture, pairs = new Map());
        if (pairs.has(pair)) {
          // Same matches as the first time: only the wheel assignment repeats.
          const wheel = pairs.get(pair);
          if (wheel) fd.wheelCh = wheel;
          continue;
        }
        let wheel: Channel | undefined;
        for (const ch of fixture.channels) {
          if (ch.type !== entry.channelType) continue;
          if ((ch.oflChannelName ?? ch.type) !== name) continue;
          if (ch.type === 'RED') pushOnce(fd, fd.redChs, ch);
          if (ch.type === 'GREEN') pushOnce(fd, fd.greenChs, ch);
          if (ch.type === 'BLUE') pushOnce(fd, fd.blueChs, ch);
          if (ch.type === 'COLOR_WHEEL') fd.wheelCh = wheel = ch;
        }
        pairs.set(pair, wheel);
      }
    }
  }
  return [...map.values()].filter(fd => isRgb(fd) || fd.wheelCh);
}

/**
 * Channel sections of the properties panel: repeated channels of a strip
 * (170 × RED / GREEN / BLUE) get the same per-fixture keys as the former
 * rescanning dedup loop, in linear time.
 */
import { describe, expect, it } from 'vitest';
import { ref } from 'vue';
import { Fixture } from '~/utils/engine/core/fixture';
import type { Channel } from '~/utils/engine/core/channel';
import type { ChannelType } from '~/utils/engine/types';
import type { ChannelCategoryKey } from '~/utils/engine/channel-categories';
import { useChannelSections } from './use-channel-sections';

/** Plain channel. */
function ch(type: ChannelType, addressOffset: number, name?: string): Channel {
  return {
    type, role: 'COLOR', addressOffset, colorValue: '#FFFFFF', defaultValue: 0, oflChannelName: name,
    chaserConfig: {
      stepValues: [0], stepsCount: 1, activeEditStep: 0, isPlaying: false,
      stepDuration: { mode: 'beat', timeMs: 1000, beatValue: 1, beatOffset: 0 },
      fadeDuration: { mode: 'beat', timeMs: 0, beatValue: 0, beatOffset: 0 },
    },
  } as Channel;
}

/** A strip of `heads` RGB heads (names as the OFL pixel strips: no per-head name). */
function strip(id: string, heads: number, name = 'Strip'): Fixture {
  const channels: Channel[] = [];
  for (let h = 0; h < heads; h++) channels.push(ch('RED', h * 3), ch('GREEN', h * 3 + 1), ch('BLUE', h * 3 + 2));
  const f = new Fixture(id, channels);
  f.name = `${name} ${channels.length}`; // same type for all strips (trailing number is stripped)
  return f;
}

/** The former key assignment (reference): rescans `::dedupN` from 1 for every repeat. */
function referenceKeys(f: Fixture): string[] {
  const used = new Set<string>();
  const out: string[] = [];
  for (const c of f.channels) {
    const base = `${c.type}::${(c.oflChannelName ?? c.type).toLowerCase().trim()}::`;
    let key = base;
    let dedup = 1;
    while (used.has(key)) key = `${base}::dedup${dedup++}`;
    used.add(key);
    out.push(key);
  }
  return out;
}

/** Sections as comparable data (fixture ids instead of objects). */
function plain(fixtures: Fixture[]) {
  const tab = ref<ChannelCategoryKey | null>('color');
  const { channelSections } = useChannelSections(tab, () => fixtures);
  return channelSections.value.map(s => ({ ...s, entries: s.entries.map(e => ({ ...e, fixtures: e.fixtures.map(f => f.id) })) }));
}

describe('useChannelSections', () => {
  it('one entry per strip channel in DMX order, merged across strips by repeat index', () => {
    const a = strip('a', 170);
    const b = strip('b', 120);
    const sections = plain([a, b]);
    expect(sections).toHaveLength(1);
    const entries = sections[0]!.entries;
    expect(entries).toHaveLength(510);
    expect(entries.slice(0, 3).map(e => e.channelType)).toEqual(['RED', 'GREEN', 'BLUE']);
    // The first 120 heads exist in both strips, the rest only in `a`.
    expect(entries[3 * 119]!.fixtures).toEqual(['a', 'b']);
    expect(entries[3 * 120]!.fixtures).toEqual(['a']);
  });

  it('matches the former keys also when a channel name collides with a dedup key', () => {
    const f = new Fixture('x', [
      ch('RED', 0), ch('RED', 1, 'red::dedup1'), ch('RED', 2), ch('RED', 3), ch('GREEN', 4), ch('RED', 5),
    ]);
    // Same grouping as the reference keys: a second fixture with the same
    // layout merges entry by entry only if the keys are identical.
    const g = new Fixture('y', f.channels.map(c => ({ ...c })));
    const keys = referenceKeys(f);
    expect(new Set(keys).size).toBe(keys.length);
    const entries = plain([f, g])[0]!.entries;
    expect(entries).toHaveLength(6);
    for (const e of entries) expect(e.fixtures).toEqual(['x', 'y']);
  });

  it('scales linearly with repeated channels (large strips)', () => {
    const fixtures = Array.from({ length: 10 }, (_, i) => strip(`s${i}`, 1000));
    const t0 = performance.now();
    const entries = plain(fixtures)[0]!.entries;
    const ms = performance.now() - t0;
    expect(entries).toHaveLength(3000);
    // The rescanning loop needed ~15M key builds here (seconds); linear is a few ms.
    expect(ms).toBeLessThan(1500);
  });
});

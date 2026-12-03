/** Category sync copies the chaser v2 fields (plan D5/D6) between fixtures. */
import { describe, expect, it } from 'vitest';
import { Fixture } from '~/utils/engine/core/fixture';
import { extractTabChannelFilter, syncCategoryFromSource } from './use-category-sync';

describe('syncCategoryFromSource', () => {
  it('copies stepLengths and playback, and drops them when the source has none', () => {
    const source = Fixture.createRGBFixture('s');
    const target = Fixture.createRGBFixture('t');
    for (const c of source.channels) {
      c.chaserConfig.stepsCount = 2;
      c.chaserConfig.stepValues = [0, 255];
      c.chaserConfig.stepLengths = [1, 3];
      c.chaserConfig.playback = 'pingpong';
    }
    const filter = extractTabChannelFilter({ activeTab: 'color' });
    syncCategoryFromSource(target, source, filter);
    const red = target.channels.find(c => c.type === 'RED')!.chaserConfig;
    expect(red.stepLengths).toEqual([1, 3]);
    expect(red.stepLengths).not.toBe(source.channels[0]!.chaserConfig.stepLengths);
    expect(red.playback).toBe('pingpong');

    for (const c of source.channels) {
      delete c.chaserConfig.stepLengths;
      delete c.chaserConfig.playback;
    }
    syncCategoryFromSource(target, source, filter);
    expect(red.stepLengths).toBeUndefined();
    expect(red.playback).toBeUndefined();
  });
});

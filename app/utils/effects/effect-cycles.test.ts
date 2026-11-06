/**
 * `applyEffectCycles`: the common restart length written into the chasers.
 */
import { describe, expect, it } from 'vitest';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { ChannelChaserConfig, ChannelType } from '~/utils/engine/types';
import { createEffect, createMotionSegment } from './defaults';
import { applyEffectCycles } from './effect-cycles';

/** A chaser in beat mode with `steps` steps of `beats` each. */
function chaser(steps: number, beats: number): ChannelChaserConfig {
  return {
    stepValues: Array.from({ length: steps }, () => 0),
    stepsCount: steps,
    activeEditStep: 0,
    isPlaying: steps > 1,
    stepDuration: { mode: 'beat', timeMs: 1000, beatValue: beats, beatOffset: 0 },
    fadeDuration: { mode: 'beat', timeMs: 0, beatValue: 0, beatOffset: 0 },
  };
}

/** Minimal fixture with the given channels (only what the helper reads). */
function fixture(id: string, channels: [ChannelType, ChannelChaserConfig][]): Fixture {
  return { id, channels: channels.map(([type, chaserConfig]) => ({ type, chaserConfig })) } as unknown as Fixture;
}

describe('applyEffectCycles', () => {
  it('writes the longest layer of the same unit into every category channel', () => {
    const red = chaser(2, 1);
    const dim = chaser(1, 1);
    const fx = fixture('f', [['RED', red], ['DIMMER', dim]]);
    const effect = createEffect('color', 'motion', ['f']);
    effect.motion.items.push(createMotionSegment('travel'));
    expect(applyEffectCycles([effect], [fx])).toBe(true);
    // Motion is 8 beats, steps 2 beats: common cycle 8.
    expect(red.cycle).toBe(8);
    // The dimmer is not in the color effect.
    expect(dim.cycle).toBeUndefined();
    // Nothing changes on a second run.
    expect(applyEffectCycles([effect], [fx])).toBe(false);
  });

  it('removes the cycle once a channel leaves every effect', () => {
    const red = chaser(2, 1);
    red.cycle = 8;
    expect(applyEffectCycles([], [fixture('f', [['RED', red]])])).toBe(true);
    expect(red.cycle).toBeUndefined();
  });

  it('leaves a static effect without a cycle', () => {
    const red = chaser(1, 1);
    applyEffectCycles([createEffect('color', 'motion', ['f'])], [fixture('f', [['RED', red]])]);
    expect(red.cycle).toBeUndefined();
  });
});

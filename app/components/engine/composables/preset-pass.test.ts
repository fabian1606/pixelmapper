/**
 * "One pass" of a preset (live duration 'once'): longest section among the
 * effects' motion / texture layers and the channels' steps.
 */
import { describe, expect, it } from 'vitest';
import type { ChannelChaserConfig } from '~/utils/engine/types';
import type { Preset } from '~/utils/engine/preset-types';
import { createEffect, createMotionSegment, createTexture } from '~/utils/effects/defaults';
import { presetPassLengthMs, stepsSectionMs } from './preset-pass';

/** 120 BPM → 500 ms per beat. */
const BPM = 120;

/** Chaser with `n` steps of `beats` beats each. */
function steps(n: number, beats: number, extra: Partial<ChannelChaserConfig> = {}): ChannelChaserConfig {
  const speed = { mode: 'beat' as const, timeMs: 1000, beatValue: beats, beatOffset: 0 };
  return { stepValues: Array(n).fill(0), stepsCount: n, activeEditStep: 0, isPlaying: true, stepDuration: speed, fadeDuration: { ...speed, beatValue: 0 }, ...extra };
}

/** Preset with one effect row and one channel row. */
function presetWith(effectBeats: { motion?: number; textureMs?: number }, chaserCfg?: ChannelChaserConfig): Preset {
  const effect = createEffect('intensity', 'motion', []);
  if (effectBeats.motion) {
    effect.motion.items = [createMotionSegment('travel')];
    effect.motion.timing.speed.beatValue = effectBeats.motion;
  }
  if (effectBeats.textureMs) {
    effect.texture.items = [createTexture('noise')];
    effect.texture.timing.speed = { ...effect.texture.timing.speed, mode: 'time', timeMs: effectBeats.textureMs };
  }
  return {
    id: 'p',
    name: 'P',
    createdAt: '',
    categories: [
      { type: 'dimmer', label: 'fx', fixtureIds: ['a'], channels: [], effect },
      { type: 'color', label: 'c', fixtureIds: ['a'], channels: chaserCfg ? [{ channelIndex: 0, channelType: 'RED', stepValues: [0], chaserConfig: chaserCfg }] : [] },
    ],
  };
}

describe('presetPassLengthMs', () => {
  it('is one beat when nothing animates', () => {
    expect(presetPassLengthMs(presetWith({}), BPM)).toBe(500);
  });

  it('uses the longest of motion (beats) and texture (ms)', () => {
    expect(presetPassLengthMs(presetWith({ motion: 8 }), BPM)).toBe(4000);
    expect(presetPassLengthMs(presetWith({ motion: 2, textureMs: 3000 }), BPM)).toBe(3000);
  });

  it('counts the steps section (stepsCount × step length or the sum of stepLengths)', () => {
    expect(presetPassLengthMs(presetWith({ motion: 2 }, steps(4, 1)), BPM)).toBe(2000);
    expect(presetPassLengthMs(presetWith({ motion: 2 }, steps(2, 1, { stepLengths: [3, 5] })), BPM)).toBe(4000);
  });
});

describe('stepsSectionMs', () => {
  it('ignores single-step chasers and handles time mode', () => {
    expect(stepsSectionMs(steps(1, 4), BPM)).toBe(0);
    const timed = steps(3, 1);
    timed.stepDuration = { ...timed.stepDuration, mode: 'time', timeMs: 250 };
    expect(stepsSectionMs(timed, BPM)).toBe(750);
  });
});

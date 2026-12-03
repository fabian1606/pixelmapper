// @vitest-environment node
/**
 * Parity of the TS timing math with rs-engine (effect-editor plan §2.3):
 * both run the shared vectors `rs-engine/core/src/timing_vectors.json`.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ChannelChaserConfig, SpeedConfig } from '~/utils/engine/types';
import type { Effect, Playback } from './types';
import {
  chaserSection, chaserStepPosition, effectCycle, elementProgress, layerProgress,
  playbackProgress, stepPosition,
} from './timing';

interface ProgressCase { name: string; clock: number; length: number; cycle: number; playback: Playback; p: number }
interface LayerCase { name: string; speed: SpeedConfig; playback: Playback; cycle: number; beatTime: number; timeMs: number; p: number }
interface StepCase { name: string; lengths: number[]; clock: number; cycle: number; playback: Playback; index: number; prev: number; inStep: number }

const vectors = JSON.parse(readFileSync(new URL('../../../rs-engine/core/src/timing_vectors.json', import.meta.url), 'utf8')) as {
  progress: ProgressCase[];
  layer: LayerCase[];
  steps: StepCase[];
};

/** A beat speed of `beatValue` with `beatOffset`. */
function beats(beatValue: number, beatOffset = 0): SpeedConfig {
  return { mode: 'beat', timeMs: 500, beatValue, beatOffset };
}

/** A playing chaser with `count` steps of 1 beat. */
function chaser(count: number, extra: Partial<ChannelChaserConfig> = {}): ChannelChaserConfig {
  return {
    stepValues: Array.from({ length: count }, (_, i) => i * 10),
    stepsCount: count,
    activeEditStep: 0,
    isPlaying: true,
    stepDuration: beats(1),
    fadeDuration: beats(0),
    ...extra,
  };
}

/** An effect with the given motion/texture lengths (beats) and element counts. */
function effect(motion: [number, number], texture: [number, number]): Pick<Effect, 'motion' | 'texture'> {
  const layer = ([len, items]: [number, number]) => ({
    timing: { speed: beats(len), playback: 'loop' as const },
    items: Array.from({ length: items }, () => ({}) as never),
  });
  return { motion: layer(motion), texture: layer(texture) };
}

describe('timing parity with rs-engine', () => {
  it.each(vectors.progress)('progress: $name', (c) => {
    expect(playbackProgress(c.clock, c.length, c.cycle, c.playback)).toBeCloseTo(c.p, 4);
  });

  it.each(vectors.layer)('layer: $name', (c) => {
    expect(layerProgress({ speed: c.speed, playback: c.playback }, c.cycle, c.beatTime, c.timeMs)).toBeCloseTo(c.p, 4);
  });

  it.each(vectors.steps)('steps: $name', (c) => {
    const got = stepPosition(c.lengths, c.clock, c.cycle, c.playback);
    expect(got).not.toBeNull();
    expect(got!.index).toBe(c.index);
    expect(got!.prev).toBe(c.prev);
    expect(got!.inStep).toBeCloseTo(c.inStep, 4);
  });
});

describe('timing helpers', () => {
  it('element windows are half-open except at 1', () => {
    expect(elementProgress(0.25, 0.5, 0.5)).toBeNull();
    expect(elementProgress(0.25, 0.5, 0.375)).toBeCloseTo(0.5);
    expect(elementProgress(0.5, 1, 1)).toBe(1);
  });

  it('chaser steps use their own lengths, playback and cycle', () => {
    const c = chaser(3, { stepLengths: [1, 2, 1] });
    expect(chaserStepPosition(c, 2.5, 0)?.index).toBe(1);
    expect(chaserStepPosition({ ...c, cycle: 3 }, 3.5, 0)?.index).toBe(0);
    expect(chaserStepPosition({ ...c, playback: 'once-hold' }, 99, 0)?.index).toBe(2);
    // Offset shifts the clock.
    expect(chaserStepPosition({ ...c, stepDuration: beats(1, 1) }, 0.5, 0)?.index).toBe(1);
  });

  it('static chasers take no part in the cycle', () => {
    expect(chaserSection(chaser(1))).toBeNull();
    expect(chaserSection(chaser(4, { isPlaying: false }))).toBeNull();
    expect(chaserSection(chaser(4, { stepLengths: [2, 2] }))).toEqual({ unit: 'beat', length: 6 });
  });

  it('the cycle is the longest non-empty layer of one unit', () => {
    // Steps 4 beats, motion 8 beats with a segment, empty texture of 16 beats.
    expect(effectCycle(effect([8, 1], [16, 0]), chaser(4), 'beat')).toBe(8);
    expect(effectCycle(effect([8, 0], [16, 0]), chaser(4), 'beat')).toBe(4);
    expect(effectCycle(effect([8, 1], [16, 0]), chaser(4), 'time')).toBe(0);
    const timed = chaser(2, { stepDuration: { mode: 'time', timeMs: 1500, beatValue: 1, beatOffset: 0 } });
    expect(effectCycle(effect([8, 1], [2, 1]), timed, 'time')).toBe(3000);
  });
});

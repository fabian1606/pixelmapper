// @vitest-environment node
/**
 * Playhead from the engine clock (plan §4.4): axis position, per-layer
 * progress (engine math), header label and frame extrapolation.
 */
import { describe, expect, it } from 'vitest';
import type { ChannelChaserConfig } from '~/utils/engine/types';
import { createEffect, createMotionSegment } from './defaults';
import { computeTimelineLayout } from './timeline-layout';
import { computePlayhead, extrapolateClock } from './timeline-playhead';

/** Effect with one segment on an 8-beat motion and a 2-step chaser of `stepBeats`. */
function setup(stepBeats = 1, motionMode: 'beat' | 'time' = 'beat') {
  const effect = createEffect('color', [1]);
  effect.motion.items = [createMotionSegment('travel')];
  if (motionMode === 'time') effect.motion.timing.speed = { mode: 'time', timeMs: 2000, beatValue: 8, beatOffset: 0 };
  const steps: ChannelChaserConfig = {
    stepValues: [0, 255], stepsCount: 2, activeEditStep: 0, isPlaying: true,
    stepDuration: { mode: 'beat', timeMs: 500, beatValue: stepBeats, beatOffset: 0 },
    fadeDuration: { mode: 'beat', timeMs: 0, beatValue: 0, beatOffset: 0 },
  };
  return { effect, steps };
}

describe('computePlayhead', () => {
  it('shares the axis among same-unit layers and wraps at the total', () => {
    const { effect, steps } = setup();
    const layout = computeTimelineLayout({ effect, steps, activeLayer: 'motion', bpm: 120 });
    const ph = computePlayhead(layout, effect, steps, { beatTime: 29, timeMs: 14500 });
    expect(ph.axis).toBe(5);
    expect(ph.label).toBe('2.2');
    expect(ph.layers.motion.progress).toBeCloseTo(5 / 8);
    // Steps: 2-beat section → 29 mod 8 = 5 → pass 2, 1 beat in → step 1.
    expect(ph.layers.steps.progress).toBeCloseTo(0.5);
    expect(ph.layers.steps.stepIndex).toBe(1);
    expect(ph.layers.steps.axis).toBe(5);
  });

  it('gives foreign-unit layers their own position and shows seconds in time mode', () => {
    const { effect, steps } = setup(2, 'time');
    const beatLayout = computeTimelineLayout({ effect, steps, activeLayer: 'steps', bpm: 120 });
    const ph = computePlayhead(beatLayout, effect, steps, { beatTime: 3, timeMs: 2500 });
    expect(ph.axis).toBe(3);
    expect(ph.layers.motion.foreignUnit).toBe(true);
    // 2500 ms mod 2000 = 500 ms = 1 beat at 120 BPM.
    expect(ph.layers.motion.axis).toBeCloseTo(1);
    expect(ph.layers.motion.progress).toBeCloseTo(0.25);

    const timeLayout = computeTimelineLayout({ effect, steps, activeLayer: 'motion', bpm: 120 });
    expect(computePlayhead(timeLayout, effect, steps, { beatTime: 3, timeMs: 2500 }).label).toBe('0.5s');
  });

  it('static steps have no step index', () => {
    const { effect, steps } = setup();
    const single = { ...steps, stepsCount: 1, stepValues: [10] };
    const layout = computeTimelineLayout({ effect, steps: single, activeLayer: 'steps', bpm: 120 });
    expect(computePlayhead(layout, effect, single, { beatTime: 1, timeMs: 500 }).layers.steps.stepIndex).toBeNull();
  });
});

describe('extrapolateClock', () => {
  it('advances beats at the BPM and clamps the gap', () => {
    expect(extrapolateClock({ beatTime: 1, timeMs: 500 }, 250, 120, 1000)).toEqual({ beatTime: 1.5, timeMs: 750 });
    expect(extrapolateClock({ beatTime: 1, timeMs: 500 }, 5000, 120, 100)).toEqual({ beatTime: 1.2, timeMs: 600 });
    expect(extrapolateClock({ beatTime: 1, timeMs: 500 }, -10, 120)).toEqual({ beatTime: 1, timeMs: 500 });
  });
});

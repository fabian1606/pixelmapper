// @vitest-environment node
/**
 * Snapping (rule 27, D11), ruler ticks and the position formatters of the
 * effect timeline.
 */
import { describe, expect, it } from 'vitest';
import type { ChannelChaserConfig } from '~/utils/engine/types';
import { createEffect, createMotionSegment } from './defaults';
import { computeTimelineLayout } from './timeline-layout';
import { snap, snapTargets } from './timeline-snap';
import type { SnapTarget } from './timeline-snap';
import { convertLength, formatBarBeat, formatPosition, formatSeconds, gridStep, rulerTicks, speedLengthIn } from './timeline-units';

/** Effect with segments a (0..0.5) and b (0.5..1) on an 8-beat motion, and 2 steps of 2 beats. */
function layout() {
  const effect = createEffect('color', 'motion', [1]);
  effect.motion.items = [
    createMotionSegment('travel', { id: 'a', start: 0, end: 0.5 }),
    createMotionSegment('expand', { id: 'b', start: 0.5, end: 1 }),
  ];
  const steps: ChannelChaserConfig = {
    stepValues: [0, 255], stepsCount: 2, activeEditStep: 0, isPlaying: true,
    stepDuration: { mode: 'beat', timeMs: 500, beatValue: 1.5, beatOffset: 0 },
    fadeDuration: { mode: 'beat', timeMs: 0, beatValue: 0, beatOffset: 0 },
  };
  return computeTimelineLayout({ effect, steps, activeLayer: 'motion', bpm: 120 });
}

describe('snapTargets', () => {
  it('holds every element edge of all layers, incl. repetitions', () => {
    const edges = [...new Set(snapTargets(layout(), { grid: false }).map(t => t.value))];
    // Motion 0, 4, 8; steps (3-beat section) every 1.5 beats incl. ghosts.
    expect(edges).toEqual([0, 1.5, 3, 4, 4.5, 6, 7.5, 8]);
  });

  it('keeps edges of different owners at the same spot (a drag removes only its own)', () => {
    const targets = snapTargets(layout(), { grid: false }).filter(t => t.value === 4);
    expect(new Set(targets.map(t => t.id)).size).toBeGreaterThan(1);
  });

  it('excludes the dragged element', () => {
    const targets = snapTargets(layout(), { grid: false, exclude: { layer: 'motion', id: 'a' } });
    expect(targets.filter(t => t.id === 'a')).toEqual([]);
    expect(targets.some(t => t.id === 'b' && t.value === 4)).toBe(true);
  });

  it('adds the 1/16-beat grid', () => {
    const grid = snapTargets(layout()).filter(t => t.kind === 'grid');
    expect(grid).toHaveLength(8 * 16 + 1);
    expect(grid[1]!.value).toBeCloseTo(1 / 16);
  });
});

describe('snap', () => {
  const targets: SnapTarget[] = [
    { value: 1, kind: 'grid' },
    { value: 1, kind: 'element', layer: 'motion', id: 'x' },
    { value: 2, kind: 'grid' },
  ];

  it('snaps to the nearest target within the threshold, element first on ties', () => {
    expect(snap(1.05, targets, 0.1)).toEqual({ value: 1, target: targets[1] });
    expect(snap(1.9, targets, 0.2).value).toBe(2);
  });

  it('keeps the value outside the threshold or with Alt', () => {
    expect(snap(1.5, targets, 0.1)).toEqual({ value: 1.5, target: null });
    expect(snap(1.05, targets, 0.1, true)).toEqual({ value: 1.05, target: null });
  });
});

describe('units and ruler', () => {
  it('converts between beats and ms at the BPM', () => {
    expect(convertLength(2, 'beat', 'time', 120)).toBe(1000);
    expect(convertLength(1000, 'time', 'beat', 60)).toBe(1);
    expect(gridStep('time', 120)).toBeCloseTo(31.25);
    expect(speedLengthIn({ mode: 'beat', timeMs: 0, beatValue: 1, beatOffset: 0 }, 'time', 120)).toBe(500);
  });

  it('formats Bar.Beat 1-based and seconds', () => {
    expect(formatBarBeat(0)).toBe('1.1');
    expect(formatBarBeat(29)).toBe('8.2');
    expect(formatBarBeat(3.9999999999)).toBe('2.1');
    expect(formatBarBeat(-3)).toBe('1.1');
    expect(formatSeconds(12_345)).toBe('12.3s');
    expect(formatPosition(4, 'beat')).toBe('2.1');
    expect(formatPosition(1500, 'time')).toBe('1.5s');
  });

  it('labels bars and beats', () => {
    const ticks = rulerTicks(8, 'beat');
    expect(ticks).toHaveLength(9);
    expect(ticks.filter(t => t.major).map(t => t.label)).toEqual(['1', '2', '3']);
    expect(ticks[1]!.label).toBe('1.2');
  });

  it('thins ticks with a minimum step and labels seconds', () => {
    expect(rulerTicks(32, 'beat', 3).map(t => t.pos)).toEqual([0, 4, 8, 12, 16, 20, 24, 28, 32]);
    const sec = rulerTicks(2000, 'time');
    expect(sec.map(t => [t.pos, t.major, t.label])).toEqual([[0, true, '0s'], [500, false, ''], [1000, true, '1s'], [1500, false, ''], [2000, true, '2s']]);
    expect(rulerTicks(0, 'beat')).toEqual([]);
  });
});

// @vitest-environment node
/**
 * Steps edits on a chaser (rules 25, 28, 29; plan D6).
 */
import { describe, expect, it } from 'vitest';
import type { ChannelChaserConfig } from '~/utils/engine/types';
import { chaserStepLengths, stepStarts } from './timing';
import { deleteStep, dragStepBoundary, insertStepAt, minStepLength, normalizeStepLengths, resizeStep, setStepsTotal, splitSingleStep } from './step-edits';

/** Chaser with `count` steps of `beats` (values 0, 10, 20 …). */
function chaser(count: number, beats = 1, extra: Partial<ChannelChaserConfig> = {}): ChannelChaserConfig {
  return {
    stepValues: Array.from({ length: count }, (_, i) => i * 10),
    stepsCount: count,
    activeEditStep: 0,
    isPlaying: true,
    stepDuration: { mode: 'beat', timeMs: 500, beatValue: beats, beatOffset: 0 },
    fadeDuration: { mode: 'beat', timeMs: 0, beatValue: 0, beatOffset: 0 },
    ...extra,
  };
}

/** Section total after a patch. */
function totalOf(c: ChannelChaserConfig): number {
  return stepStarts(chaserStepLengths(c)).total;
}

describe('dragStepBoundary (rule 25)', () => {
  it('moves the shared boundary; the section stays gapless and keeps its length', () => {
    const c = chaser(3);
    const patched = { ...c, ...dragStepBoundary(c, 1, 1.5) };
    expect(patched.stepLengths).toEqual([1.5, 0.5, 1]);
    expect(totalOf(patched)).toBe(3);
  });

  it('keeps the minimum length on both sides and ignores invalid boundaries', () => {
    const c = chaser(2);
    expect(dragStepBoundary(c, 1, 5).stepLengths).toEqual([2 - 1 / 16, 1 / 16]);
    expect(dragStepBoundary(c, 1, -5, 0.25).stepLengths).toEqual([0.25, 1.75]);
    expect(dragStepBoundary(c, 0, 1)).toEqual({});
    expect(dragStepBoundary(c, 2, 1)).toEqual({});
  });

  it('drops stepLengths again when all steps are equal', () => {
    const c = chaser(2, 1, { stepLengths: [1.5, 0.5] });
    expect(dragStepBoundary(c, 1, 1)).toEqual({ stepLengths: undefined });
    expect(normalizeStepLengths(c, [1, 2])).toEqual([1, 2]);
  });
});

describe('resizeStep and setStepsTotal', () => {
  it('gives one step its own length; the section grows', () => {
    const c = chaser(2);
    const patched = { ...c, ...resizeStep(c, 1, 3) };
    expect(patched.stepLengths).toEqual([1, 3]);
    expect(totalOf(patched)).toBe(4);
    expect(resizeStep(c, 1, 0).stepLengths).toEqual([1, 1 / 16]);
  });

  it('scales equal steps through the step duration and own lengths proportionally', () => {
    expect(setStepsTotal(chaser(4, 1), 8)).toEqual({ stepDuration: { mode: 'beat', timeMs: 500, beatValue: 2, beatOffset: 0 } });
    expect(setStepsTotal(chaser(2, 1, { stepLengths: [1, 3] }), 8).stepLengths).toEqual([2, 6]);
    const time = chaser(2, 1, { stepDuration: { mode: 'time', timeMs: 500, beatValue: 1, beatOffset: 0 } });
    expect(setStepsTotal(time, 3000).stepDuration!.timeMs).toBe(1500);
    expect(setStepsTotal(chaser(2), 0)).toEqual({});
  });
});

describe('insertStepAt (rule 28)', () => {
  it('splits the step under the position and copies its value', () => {
    const c = chaser(2, 2);
    const patch = insertStepAt(c, 2.5);
    expect(patch).toEqual({ stepLengths: [2, 0.5, 1.5], stepValues: [0, 10, 10], stepsCount: 3, activeEditStep: 2, isPlaying: true });
    expect(totalOf({ ...c, ...patch })).toBe(4);
  });

  it('keeps the minimum length at the step edges', () => {
    const patch = insertStepAt(chaser(1, 1), 0);
    expect(patch.stepLengths).toEqual([1 / 16, 1 - 1 / 16]);
    expect(patch.stepsCount).toBe(2);
  });
});

describe('splitSingleStep', () => {
  it('two steps share the full timeline length (equal halves = one step length)', () => {
    const c = { ...chaser(1, 1), ...splitSingleStep(chaser(1, 1), 8) };
    expect(c.stepsCount).toBe(2);
    expect(c.stepDuration.beatValue).toBe(4);
    expect(c.stepLengths).toBeUndefined();
    expect(chaserStepLengths(c)).toEqual([4, 4]);
    expect(c.isPlaying).toBe(true);
  });

  it('splits at a position with explicit lengths and copies the value', () => {
    const base = { ...chaser(1, 1), stepValues: [200] };
    const c = { ...base, ...splitSingleStep(base, 8, 2) };
    expect(chaserStepLengths(c)).toEqual([2, 6]);
    expect(c.stepValues).toEqual([200, 200]);
    expect(c.activeEditStep).toBe(1);
  });
});

describe('deleteStep (rule 29)', () => {
  it('the last remaining step cannot be deleted', () => {
    expect(deleteStep(chaser(1), 0)).toBeNull();
  });

  it('removes value and length; the edited step follows', () => {
    const c = chaser(3, 1, { stepLengths: [1, 2, 3], activeEditStep: 2 });
    expect(deleteStep(c, 1)).toEqual({ stepValues: [0, 20], stepsCount: 2, activeEditStep: 1, stepLengths: [1, 3] });
    expect(deleteStep(chaser(3, 1, { activeEditStep: 2 }), 2)!.activeEditStep).toBe(1);
    expect(deleteStep(chaser(3), 5)).toBeNull();
  });

  it('minStepLength is the 1/16-beat grid in the chaser unit', () => {
    expect(minStepLength(chaser(1))).toBe(1 / 16);
    expect(minStepLength(chaser(1, 1, { stepDuration: { mode: 'time', timeMs: 500, beatValue: 1, beatOffset: 0 } }), 120)).toBeCloseTo(31.25);
  });
});

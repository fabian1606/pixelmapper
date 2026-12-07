// @vitest-environment node
/**
 * `SetEffect` rebase with the motion features: the new segment fields
 * (pass, easing curve, origins, arms) merge field by field like every
 * other segment field, so a remote change of one feature survives a local
 * change of another.
 */
import { describe, expect, it } from 'vitest';
import { createMotionSegment } from '~/utils/effects/defaults';
import type { Effect, MotionSegment } from '~/utils/effects/types';
import { rebaseChange } from '../index';
import { eff, stateWithEffects } from './test-state';

/** `SetEffect` payload. */
const setEffect = (effectId: string, before: Effect | null, after: Effect | null) => ({ effectId, before, after, description: 'Edit Effect' });

/** Effect A with one expand segment `s1` with extra fields. */
const withExpand = (extra: Partial<MotionSegment> = {}) => {
  const base = eff('A');
  return { ...base, motion: { ...base.motion, items: [createMotionSegment('expand', { id: 's1', ...extra })] } };
};

describe('SetEffect with motion features', () => {
  it('local pass + remote origins → both survive', () => {
    const origins = [{ x: 0.9, y: 0.1 }];
    const res = rebaseChange(
      { type: 'SetEffect', payload: setEffect('A', withExpand(), withExpand({ pass: 'fill' })) },
      stateWithEffects([withExpand({ origins })]),
    );
    expect(res.conflicts).toEqual([]);
    expect((res.payload as { after: Effect }).after).toEqual(withExpand({ pass: 'fill', origins }));
  });

  it('local curve + remote sequence → both survive', () => {
    const curve = [{ pos: 0, value: 0 }, { pos: 0.5, value: 1 }, { pos: 1, value: 0 }];
    const res = rebaseChange(
      { type: 'SetEffect', payload: setEffect('A', withExpand(), withExpand({ curve })) },
      stateWithEffects([withExpand({ sequence: 'chain' })]),
    );
    expect(res.conflicts).toEqual([]);
    expect((res.payload as { after: Effect }).after).toEqual(withExpand({ curve, sequence: 'chain' }));
  });

  it('old snapshots without the new fields rebase unchanged', () => {
    const res = rebaseChange(
      { type: 'SetEffect', payload: setEffect('A', withExpand(), withExpand({ strength: 0.5 })) },
      stateWithEffects([withExpand()]),
    );
    expect((res.payload as { after: Effect }).after).toEqual(withExpand({ strength: 0.5 }));
  });
});

// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { createMotionSegment, createTexture } from '~/utils/effects/defaults';
import type { Effect } from '~/utils/effects/types';
import { rebaseChange } from '../index';
import { effectsOf } from './effects';
import { eff, makeState, stateWithEffects } from './test-state';

/** Tests of the `SetEffect` rebase adapter (3-way merge of one effect by id). */

/** `SetEffect` payload. */
const setEffect = (effectId: string, before: Effect | null, after: Effect | null) => ({ effectId, before, after, description: 'Edit Effect' });

/** Effect A with a travel segment `s1` of the given strength. */
const withSegment = (strength: number, extra: Partial<Effect> = {}) => {
  const base = eff('A', extra);
  return { ...base, motion: { ...base.motion, items: [createMotionSegment('travel', { id: 's1', strength })] } };
};

describe('SetEffect', () => {
  it('key scenario: offline motion edit + online fixture change of the same effect → both survive', () => {
    const before = withSegment(1);
    const after = withSegment(0.5);
    const remote = withSegment(1, { fixtureIds: [1, 2, 3] });
    const res = rebaseChange({ type: 'SetEffect', payload: setEffect('A', before, after) }, stateWithEffects([remote]));
    expect(res.skipped).toBeUndefined();
    expect(res.conflicts).toEqual([]);
    expect(res.payload).toEqual(setEffect('A', remote, withSegment(0.5, { fixtureIds: [1, 2, 3] })));
  });

  it('textures added on both sides are kept (nested lists merge by id)', () => {
    const before = eff('A');
    const local = { ...eff('A'), texture: { ...before.texture, items: [createTexture('noise', { id: 't1' })] } };
    const remote = { ...eff('A'), texture: { ...before.texture, items: [createTexture('noise', { id: 't2' })] } };
    const res = rebaseChange({ type: 'SetEffect', payload: setEffect('A', before, local) }, stateWithEffects([remote]));
    const after = (res.payload as { after: Effect }).after;
    expect(after.texture.items.map(t => t.id).sort()).toEqual(['t1', 't2']);
  });

  it('same field edited on both sides → local wins + conflict', () => {
    const res = rebaseChange(
      { type: 'SetEffect', payload: setEffect('A', withSegment(1), withSegment(0.5)) },
      stateWithEffects([withSegment(0.2)]),
    );
    expect((res.payload as { after: Effect }).after).toEqual(withSegment(0.5));
    expect(res.conflicts).toEqual([
      { entityId: 's1', path: ['A', 'motion', 'items', 's1', 'strength'], base: 1, local: 0.5, remote: 0.2, kind: 'modify-modify' },
    ]);
  });

  it('create of a new effect passes through and keeps other effects untouched', () => {
    const created = eff('N');
    const res = rebaseChange({ type: 'SetEffect', payload: setEffect('N', null, created) }, stateWithEffects([eff('B')]));
    expect(res.payload).toEqual(setEffect('N', null, created));
    expect(res.conflicts).toEqual([]);
  });

  it('local delete of an unchanged effect → deleted', () => {
    const res = rebaseChange({ type: 'SetEffect', payload: setEffect('A', eff('A'), null) }, stateWithEffects([eff('A')]));
    expect(res.skipped).toBeUndefined();
    expect(res.payload).toEqual(setEffect('A', eff('A'), null));
  });

  it('local delete of an effect edited remotely → kept (skipped) with remove-modify conflict', () => {
    const res = rebaseChange({ type: 'SetEffect', payload: setEffect('A', eff('A'), null) }, stateWithEffects([withSegment(1)]));
    expect(res.skipped).toMatch(/A/);
    expect(res.conflicts.map(c => c.kind)).toEqual(['remove-modify']);
  });

  it('delete of an effect already deleted remotely → skipped without conflict', () => {
    const res = rebaseChange({ type: 'SetEffect', payload: setEffect('A', eff('A'), null) }, stateWithEffects([]));
    expect(res.skipped).toBeDefined();
    expect(res.conflicts).toEqual([]);
  });

  it('edit of an effect deleted remotely → re-created with remove-modify conflict', () => {
    const res = rebaseChange({ type: 'SetEffect', payload: setEffect('A', eff('A'), withSegment(1)) }, stateWithEffects([]));
    expect(res.payload).toEqual(setEffect('A', null, withSegment(1)));
    expect(res.conflicts.map(c => c.kind)).toEqual(['remove-modify']);
  });

  it('works on snapshots without an effects field and does not alias the state', () => {
    const legacy = makeState();
    delete (legacy as { effects?: unknown }).effects;
    expect(effectsOf(legacy)).toEqual([]);
    const current = stateWithEffects([withSegment(1)]);
    const res = rebaseChange({ type: 'SetEffect', payload: setEffect('A', withSegment(1), withSegment(0.5)) }, current);
    (res.payload as { before: Effect }).before.motion.items[0]!.strength = 99;
    expect(effectsOf(current)[0]!.motion.items[0]!.strength).toBe(1);
  });

  it('rebases SetEffect children of a composite (split = one undo step)', () => {
    const rest = eff('A', { fixtureIds: [1] });
    const copy = eff('C', { fixtureIds: [2] });
    const payload = {
      description: 'Edit Effect',
      children: [
        { commandType: 'SetEffect', payload: setEffect('A', eff('A'), rest) },
        { commandType: 'SetEffect', payload: setEffect('C', null, copy) },
      ],
    };
    const res = rebaseChange({ type: 'Composite', payload }, stateWithEffects([eff('A')]));
    expect(res.skipped).toBeUndefined();
    expect((res.payload as typeof payload).children.map(c => (c.payload as { after: Effect }).after)).toEqual([rest, copy]);
  });
});

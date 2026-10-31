/**
 * Effect identity (plan §2.2): lookup without side effects and the
 * split/create/steal rules of the first edit.
 */
import { describe, expect, it } from 'vitest';
import { createEffect, createMotionSegment } from './defaults';
import { findEffectForSelection, removeFixturesFromEffects, resolveEffectForEdit } from './effect-identity';
import type { Effect } from './types';

/** Deterministic id source for new effects. */
function ids(): () => string {
  let n = 0;
  return () => `new-${++n}`;
}

/** An effect with one travel segment so copies can be told apart from empty effects. */
function withMotion(id: string, fixtureIds: (string | number)[], category: Effect['category'] = 'color'): Effect {
  const e = createEffect(category, fixtureIds, id);
  e.motion.items.push(createMotionSegment('travel'));
  return e;
}

describe('findEffectForSelection', () => {
  const list = [withMotion('a', [1, 2, 3]), withMotion('b', [4, 5]), withMotion('i', [1, 2, 3], 'intensity')];

  it('matches an effect with exactly the selected fixtures', () => {
    expect(findEffectForSelection(list, 'color', [3, 2, 1])).toEqual({ effect: list[0], relation: 'exact' });
  });

  it('shows the containing effect for a subset (opening never splits)', () => {
    const r = findEffectForSelection(list, 'color', [1, 2]);
    expect(r).toEqual({ effect: list[0], relation: 'subset' });
  });

  it('shows the effect when the selection adds unassigned fixtures', () => {
    expect(findEffectForSelection(list, 'color', [4, 5, 9]).relation).toBe('superset');
  });

  it('reports mixed for several effects and none for unassigned fixtures', () => {
    expect(findEffectForSelection(list, 'color', [3, 4])).toEqual({ effect: null, relation: 'mixed' });
    expect(findEffectForSelection(list, 'color', [9])).toEqual({ effect: null, relation: 'none' });
    expect(findEffectForSelection(list, 'color', [])).toEqual({ effect: null, relation: 'none' });
  });

  it('keeps categories apart', () => {
    expect(findEffectForSelection(list, 'intensity', [1, 2, 3]).effect?.id).toBe('i');
    expect(findEffectForSelection(list, 'position', [1, 2, 3]).relation).toBe('none');
  });

  it('treats a partial overlap plus outside fixtures as mixed', () => {
    expect(findEffectForSelection(list, 'color', [1, 9]).relation).toBe('mixed');
  });
});

describe('resolveEffectForEdit', () => {
  it('returns null for an empty selection', () => {
    expect(resolveEffectForEdit([], 'color', [])).toBeNull();
  });

  it('edits an exact match without structural changes', () => {
    const list = [withMotion('a', [1, 2])];
    const r = resolveEffectForEdit(list, 'color', [2, 1], ids())!;
    expect(r.effect.id).toBe('a');
    expect(r.changes).toEqual([]);
    expect(r.effects).toEqual(list);
  });

  it('splits a subset into a copy; the rest keeps the original', () => {
    const list = [withMotion('a', [1, 2, 3])];
    const r = resolveEffectForEdit(list, 'color', [2, 3], ids())!;
    expect(r.relation).toBe('subset');
    expect(r.effect.id).toBe('new-1');
    expect(r.effect.fixtureIds).toEqual([2, 3]);
    // The copy carries the motion of the original.
    expect(r.effect.motion.items).toHaveLength(1);
    expect(r.effects.map(e => [e.id, e.fixtureIds])).toEqual([['a', [1]], ['new-1', [2, 3]]]);
    expect(r.changes.map(c => [c.effectId, c.before?.fixtureIds ?? null, c.after?.fixtureIds ?? null])).toEqual([
      ['a', [1, 2, 3], [1]],
      ['new-1', null, [2, 3]],
    ]);
    // The input list is untouched.
    expect(list[0]!.fixtureIds).toEqual([1, 2, 3]);
  });

  it('grows an effect to a superset of unassigned fixtures', () => {
    const list = [withMotion('a', [1, 2])];
    const r = resolveEffectForEdit(list, 'color', [1, 2, 3], ids())!;
    expect(r.effect.id).toBe('a');
    expect(r.effect.fixtureIds).toEqual([1, 2, 3]);
    expect(r.changes).toHaveLength(1);
  });

  it('creates a new empty effect across several effects and deletes emptied ones', () => {
    const list = [withMotion('a', [1, 2]), withMotion('b', [3, 4]), withMotion('c', [5])];
    const r = resolveEffectForEdit(list, 'color', [1, 2, 3], ids())!;
    expect(r.relation).toBe('mixed');
    expect(r.effect.id).toBe('new-1');
    expect(r.effect.motion.items).toEqual([]);
    expect(r.effects.map(e => [e.id, e.fixtureIds])).toEqual([['b', [4]], ['c', [5]], ['new-1', [1, 2, 3]]]);
    expect(r.changes.map(c => [c.effectId, c.after === null])).toEqual([['a', true], ['b', false], ['new-1', false]]);
  });

  it('creates a new effect for unassigned fixtures', () => {
    const r = resolveEffectForEdit([], 'intensity', [7, 7, 8], ids())!;
    expect(r.effect).toMatchObject({ id: 'new-1', category: 'intensity', fixtureIds: [7, 8] });
    expect(r.changes).toEqual([{ effectId: 'new-1', before: null, after: r.effect }]);
  });

  it('never touches effects of other categories', () => {
    const list = [withMotion('i', [1, 2], 'intensity')];
    const r = resolveEffectForEdit(list, 'color', [1], ids())!;
    expect(r.effects[0]).toBe(list[0]);
    expect(r.changes.map(c => c.effectId)).toEqual(['new-1']);
  });
});

describe('removeFixturesFromEffects', () => {
  it('shrinks effects and drops the ones left empty', () => {
    const list = [withMotion('a', [1, 2]), withMotion('b', [3])];
    const r = removeFixturesFromEffects(list, [2, 3]);
    expect(r.effects.map(e => [e.id, e.fixtureIds])).toEqual([['a', [1]]]);
    expect(r.changes.map(c => [c.effectId, c.after?.fixtureIds ?? null])).toEqual([['a', [1]], ['b', null]]);
  });
});

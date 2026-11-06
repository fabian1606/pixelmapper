/**
 * Effect identity (plan §2.2): lookup without side effects and the
 * split/create/steal rules of the first edit.
 */
import { describe, expect, it } from 'vitest';
import { createEffect, createMotionSegment } from './defaults';
import { assignMembers, effectsForSelection, findEffectForSelection, removeFixturesFromEffects, resolveEffectForEdit, toggleEffectMember } from './effect-identity';
import type { Effect } from './types';

/** Deterministic id source for new effects. */
function ids(): () => string {
  let n = 0;
  return () => `new-${++n}`;
}

/** An effect with one travel segment so copies can be told apart from empty effects. */
function withMotion(id: string, fixtureIds: (string | number)[], category: Effect['category'] = 'color'): Effect {
  const e = createEffect(category, 'motion', fixtureIds, id);
  e.motion.items.push(createMotionSegment('travel'));
  return e;
}

describe('findEffectForSelection', () => {
  const list = [withMotion('a', [1, 2, 3]), withMotion('b', [4, 5]), withMotion('i', [1, 2, 3], 'intensity')];

  it('matches an effect with exactly the selected fixtures', () => {
    expect(findEffectForSelection(list, 'color', 'motion', [3, 2, 1])).toEqual({ effect: list[0], relation: 'exact' });
  });

  it('shows the containing effect for a subset (opening never splits)', () => {
    const r = findEffectForSelection(list, 'color', 'motion', [1, 2]);
    expect(r).toEqual({ effect: list[0], relation: 'subset' });
  });

  it('shows the effect when the selection adds unassigned fixtures', () => {
    expect(findEffectForSelection(list, 'color', 'motion', [4, 5, 9]).relation).toBe('superset');
  });

  it('reports mixed for several effects and none for unassigned fixtures', () => {
    expect(findEffectForSelection(list, 'color', 'motion', [3, 4])).toEqual({ effect: null, relation: 'mixed' });
    expect(findEffectForSelection(list, 'color', 'motion', [9])).toEqual({ effect: null, relation: 'none' });
    expect(findEffectForSelection(list, 'color', 'motion', [])).toEqual({ effect: null, relation: 'none' });
  });

  it('keeps categories apart', () => {
    expect(findEffectForSelection(list, 'intensity', 'motion', [1, 2, 3]).effect?.id).toBe('i');
    expect(findEffectForSelection(list, 'position', 'motion', [1, 2, 3]).relation).toBe('none');
  });

  it('treats a partial overlap plus outside fixtures as mixed', () => {
    expect(findEffectForSelection(list, 'color', 'motion', [1, 9]).relation).toBe('mixed');
  });
});

describe('resolveEffectForEdit', () => {
  it('returns null for an empty selection', () => {
    expect(resolveEffectForEdit([], 'color', 'motion', [])).toBeNull();
  });

  it('edits an exact match without structural changes', () => {
    const list = [withMotion('a', [1, 2])];
    const r = resolveEffectForEdit(list, 'color', 'motion', [2, 1], { newId: ids() })!;
    expect(r.effect.id).toBe('a');
    expect(r.changes).toEqual([]);
    expect(r.effects).toEqual(list);
  });

  it('splits a subset into a copy; the rest keeps the original', () => {
    const list = [withMotion('a', [1, 2, 3])];
    const r = resolveEffectForEdit(list, 'color', 'motion', [2, 3], { newId: ids() })!;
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
    const r = resolveEffectForEdit(list, 'color', 'motion', [1, 2, 3], { newId: ids() })!;
    expect(r.effect.id).toBe('a');
    expect(r.effect.fixtureIds).toEqual([1, 2, 3]);
    expect(r.changes).toHaveLength(1);
  });

  it('creates a new empty effect across several effects and deletes emptied ones', () => {
    const list = [withMotion('a', [1, 2]), withMotion('b', [3, 4]), withMotion('c', [5])];
    const r = resolveEffectForEdit(list, 'color', 'motion', [1, 2, 3], { newId: ids() })!;
    expect(r.relation).toBe('mixed');
    expect(r.effect.id).toBe('new-1');
    expect(r.effect.motion.items).toEqual([]);
    expect(r.effects.map(e => [e.id, e.fixtureIds])).toEqual([['b', [4]], ['c', [5]], ['new-1', [1, 2, 3]]]);
    expect(r.changes.map(c => [c.effectId, c.after === null])).toEqual([['a', true], ['b', false], ['new-1', false]]);
  });

  it('creates a new effect for unassigned fixtures', () => {
    const r = resolveEffectForEdit([], 'intensity', 'motion', [7, 7, 8], { newId: ids() })!;
    expect(r.effect).toMatchObject({ id: 'new-1', category: 'intensity', fixtureIds: [7, 8] });
    expect(r.changes).toEqual([{ effectId: 'new-1', before: null, after: r.effect }]);
  });

  it('never touches effects of other categories', () => {
    const list = [withMotion('i', [1, 2], 'intensity')];
    const r = resolveEffectForEdit(list, 'color', 'motion', [1], { newId: ids() })!;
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

describe('layers', () => {
  it('keeps the layers of one category apart', () => {
    const texture = { ...createEffect('color', 'texture', [1, 2], 't') };
    const list = [withMotion('m', [1, 2]), texture];
    expect(findEffectForSelection(list, 'color', 'motion', [1, 2]).effect?.id).toBe('m');
    expect(findEffectForSelection(list, 'color', 'texture', [1, 2]).effect?.id).toBe('t');
    expect(findEffectForSelection(list, 'color', 'steps', [1, 2]).relation).toBe('none');
  });

  it('lists every effect of the slot a selection touches (timeline groups)', () => {
    const list = [withMotion('a', [1, 2]), withMotion('b', [3]), withMotion('c', [9]), createEffect('color', 'texture', [1], 't')];
    expect(effectsForSelection(list, 'color', 'motion', [1, 3]).map(e => e.id)).toEqual(['a', 'b']);
  });

  it('gives the rest of a split fresh element ids; the edited copy keeps them', () => {
    const list = [withMotion('a', [1, 2, 3])];
    const segId = list[0]!.motion.items[0]!.id;
    const r = resolveEffectForEdit(list, 'color', 'motion', [2, 3], { newId: ids() })!;
    expect(r.effect.motion.items[0]!.id).toBe(segId);
    expect(r.effects.find(e => e.id === 'a')!.motion.items[0]!.id).not.toBe(segId);
  });
});

describe('focused effect', () => {
  it('edits the focused effect in place when all its members are selected (mixed selection)', () => {
    const list = [withMotion('a', [1, 2]), withMotion('b', [3, 4])];
    const r = resolveEffectForEdit(list, 'color', 'motion', [1, 2, 3, 4], { focusedId: 'b', newId: ids() })!;
    expect(r.effect.id).toBe('b');
    expect(r.changes).toEqual([]);
  });

  it('splits only the selected members off the focused effect', () => {
    const list = [withMotion('a', [1, 2]), withMotion('b', [3, 4, 5])];
    const r = resolveEffectForEdit(list, 'color', 'motion', [1, 2, 3, 4], { focusedId: 'b', newId: ids() })!;
    expect(r.relation).toBe('subset');
    expect(r.effect.fixtureIds).toEqual([3, 4]);
    // Effect a is untouched.
    expect(r.changes.map(c => c.effectId)).toEqual(['b', 'new-1']);
  });

  it('falls back to the selection rules for a focus of another slot', () => {
    const list = [withMotion('a', [1, 2]), withMotion('b', [3, 4])];
    const r = resolveEffectForEdit(list, 'color', 'motion', [1, 3], { focusedId: 'nope', newId: ids() })!;
    expect(r.relation).toBe('mixed');
  });
});

describe('toggleEffectMember', () => {
  it('moves a fixture from its old effect of the slot into the target', () => {
    const list = [withMotion('a', [1, 2]), withMotion('b', [3, 4]), createEffect('color', 'texture', [3], 't')];
    const r = toggleEffectMember(list, 'a', 3)!;
    expect(r.joined).toBe(true);
    expect(r.effects.map(e => [e.id, e.fixtureIds])).toEqual([['a', [1, 2, 3]], ['b', [4]], ['t', [3]]]);
    expect(r.changes.map(c => c.effectId)).toEqual(['a', 'b']);
  });

  it('deletes the old effect when its last fixture leaves', () => {
    const list = [withMotion('a', [1]), withMotion('b', [3])];
    const r = toggleEffectMember(list, 'a', 3)!;
    expect(r.effects.map(e => e.id)).toEqual(['a']);
    expect(r.changes.find(c => c.effectId === 'b')!.after).toBeNull();
  });

  it('removes a member, deleting the effect with its last member', () => {
    const list = [withMotion('a', [1, 2])];
    expect(toggleEffectMember(list, 'a', 2)!.effects[0]!.fixtureIds).toEqual([1]);
    const last = toggleEffectMember([withMotion('a', [1])], 'a', 1)!;
    expect(last.joined).toBe(false);
    expect(last.effects).toEqual([]);
  });

  it('returns null for an unknown effect', () => {
    expect(toggleEffectMember([], 'x', 1)).toBeNull();
  });
});

describe('assignMembers', () => {
  it('moves a whole group in at once (one change per touched effect)', () => {
    const list = [withMotion('a', [1]), withMotion('b', [2, 3]), withMotion('c', [4])];
    const r = assignMembers(list, 'a', [2, 3, 4], true)!;
    expect(r.effects.map(e => [e.id, e.fixtureIds])).toEqual([['a', [1, 2, 3, 4]]]);
    expect(r.changes.map(c => [c.effectId, c.after?.fixtureIds ?? null])).toEqual([['a', [1, 2, 3, 4]], ['b', null], ['c', null]]);
    expect([...r.left.entries()].map(([f, e]) => [f, e.id])).toEqual([[2, 'b'], [3, 'b'], [4, 'c']]);
  });

  it('puts leaving fixtures back where they came from', () => {
    const list = [withMotion('a', [1]), withMotion('b', [2, 3])];
    const joined = assignMembers(list, 'a', [2], true)!;
    const back = assignMembers(joined.effects, 'a', [2], false, joined.left)!;
    expect(back.effects.map(e => [e.id, e.fixtureIds])).toEqual([['a', [1]], ['b', [3, 2]]]);
  });

  it('re-creates an origin that was deleted when it emptied', () => {
    const list = [withMotion('a', [1]), withMotion('b', [2])];
    const joined = assignMembers(list, 'a', [2], true)!;
    expect(joined.effects.map(e => e.id)).toEqual(['a']);
    const back = assignMembers(joined.effects, 'a', [2], false, joined.left)!;
    expect(back.effects.map(e => [e.id, e.fixtureIds])).toEqual([['a', [1]], ['b', [2]]]);
    // The motion of b comes back too.
    expect(back.effects[1]!.motion.items).toHaveLength(1);
    expect(back.changes.find(c => c.effectId === 'b')).toMatchObject({ before: null });
  });

  it('just leaves without an origin', () => {
    const r = assignMembers([withMotion('a', [1, 2])], 'a', [2], false)!;
    expect(r.effects.map(e => [e.id, e.fixtureIds])).toEqual([['a', [1]]]);
  });
});

// ── View faces (view faces plan, Phase 5) ────────────────────────────────────

describe('resolveEffectForEdit view faces', () => {
  it('gives a new effect the requested face; top is not stored', () => {
    const front = resolveEffectForEdit([], 'color', 'motion', [1, 2], { newId: ids(), view: 'front' })!;
    expect(front.effect.view).toBe('front');
    const top = resolveEffectForEdit([], 'color', 'motion', [1, 2], { newId: ids(), view: 'top' })!;
    expect('view' in top.effect).toBe(false);
  });

  it('splits an effect of the same face; the copy keeps its face', () => {
    const a: Effect = { ...withMotion('a', [1, 2, 3]), view: 'left' };
    const split = resolveEffectForEdit([a], 'color', 'motion', [1], { newId: ids(), view: 'left' })!;
    expect(split.relation).toBe('subset');
    expect(split.effect.view).toBe('left');
    expect(split.effects.every(e => e.view === 'left')).toBe(true);
    // Plain JSON clones (presets, snapshots) carry it.
    expect(JSON.parse(JSON.stringify(a)).view).toBe('left');
  });

  it('starts a new effect in another face and takes the fixtures from the old one', () => {
    // A top effect on 1–3; editing 1–3 in the right face must not reuse it.
    const top = withMotion('a', [1, 2, 3]);
    const res = resolveEffectForEdit([top], 'color', 'motion', [1, 2, 3], { newId: ids(), view: 'right' })!;
    expect(res.effect.id).not.toBe('a');
    expect(res.effect.view).toBe('right');
    expect(res.effect.fixtureIds).toEqual([1, 2, 3]);
    // The top effect lost all its fixtures (one effect per fixture and slot).
    expect(res.effects.find(e => e.id === 'a')?.fixtureIds ?? []).toEqual([]);
  });

  it('only finds effects of the requested face', () => {
    const top = withMotion('a', [1, 2]);
    expect(findEffectForSelection([top], 'color', 'motion', [1, 2]).effect?.id).toBe('a');
    expect(findEffectForSelection([top], 'color', 'motion', [1, 2], 'top').effect?.id).toBe('a');
    expect(findEffectForSelection([top], 'color', 'motion', [1, 2], 'right').relation).toBe('none');
  });
});

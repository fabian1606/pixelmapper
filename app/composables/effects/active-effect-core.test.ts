/**
 * Pure parts of `useActiveEffect`: session key, focused group, element ids
 * per layer, representative chaser and how an edit becomes one undo step.
 */
import { describe, expect, it } from 'vitest';
import { createEffect, createMotionSegment, createTexture } from '~/utils/effects/defaults';
import { resolveEffectForEdit } from '~/utils/effects/effect-identity';
import { Fixture } from '~/utils/engine/core/fixture';
import { editChanges, focusedEffect, layerElementIds, panelSelectionKey, representativeChaser, sameElementIds } from './active-effect-core';

describe('panelSelectionKey', () => {
  it('is stable per category and selection (order and duplicates ignored)', () => {
    expect(panelSelectionKey('color', [2, 1, 1])).toBe(panelSelectionKey('color', [1, 2]));
    expect(panelSelectionKey('color', [1])).not.toBe(panelSelectionKey('intensity', [1]));
  });
});

describe('focusedEffect', () => {
  const a = createEffect('color', 'motion', [1], 'a');
  a.motion.items.push(createMotionSegment('travel', { id: 's-a' }));
  const b = createEffect('color', 'motion', [2], 'b');
  b.motion.items.push(createMotionSegment('travel', { id: 's-b' }));
  const groups = { motion: [a, b], texture: [] };

  it('is the group of the selected element', () => {
    expect(focusedEffect(groups, { layer: 'motion', id: 's-b' })?.id).toBe('b');
  });

  it('is null for steps, no selection or an unknown id', () => {
    expect(focusedEffect(groups, null)).toBeNull();
    expect(focusedEffect(groups, { layer: 'steps', id: '0' })).toBeNull();
    expect(focusedEffect(groups, { layer: 'motion', id: 'nope' })).toBeNull();
  });
});

describe('layerElementIds', () => {
  it('reports step indices and the item ids of every group', () => {
    const t1 = createEffect('color', 'texture', [1], 'e1');
    t1.texture.items.push(createTexture('noise', { id: 't1' }));
    const t2 = createEffect('color', 'texture', [2], 'e2');
    t2.texture.items.push(createTexture('noise', { id: 't2' }));
    expect(layerElementIds({ motion: [], texture: [t1, t2] }, { stepsCount: 3 })).toEqual({ steps: ['0', '1', '2'], motion: [], texture: ['t1', 't2'] });
  });

  it('always has one step and empty layers without an effect', () => {
    expect(layerElementIds(null, null)).toEqual({ steps: ['0'], motion: [], texture: [] });
  });

  it('compares by value', () => {
    expect(sameElementIds(layerElementIds(null, { stepsCount: 2 }), layerElementIds(null, { stepsCount: 2 }))).toBe(true);
    expect(sameElementIds(layerElementIds(null, { stepsCount: 2 }), layerElementIds(null, { stepsCount: 3 }))).toBe(false);
  });
});

describe('representativeChaser', () => {
  it('takes the longest step count of the category channels', () => {
    const a = Fixture.createRGBFixture('a');
    const b = Fixture.createRGBFixture('b');
    b.channels[1]!.chaserConfig.stepsCount = 3;
    expect(representativeChaser([a, b], 'color')?.stepsCount).toBe(3);
    expect(representativeChaser([a, b], 'position')).toBeNull();
  });
});

describe('editChanges', () => {
  it('adds one entry for an edit of an existing effect', () => {
    const e = createEffect('color', 'motion', [1], 'e1');
    const res = resolveEffectForEdit([e], 'color', 'motion', [1])!;
    const edited = { ...res.effect, texture: { ...res.effect.texture, items: [createTexture('noise', { id: 't' })] } };
    expect(editChanges(res, edited)).toEqual([{ effectId: 'e1', before: e, after: edited }]);
  });

  it('returns nothing for an unchanged existing effect', () => {
    const e = createEffect('color', 'motion', [1], 'e1');
    const res = resolveEffectForEdit([e], 'color', 'motion', [1])!;
    expect(editChanges(res, res.effect)).toEqual([]);
  });

  it('folds the edit into the created effect (one undo step with the split)', () => {
    const e = createEffect('color', 'motion', [1, 2], 'e1');
    const res = resolveEffectForEdit([e], 'color', 'motion', [1], { newId: () => 'copy' })!;
    const edited = { ...res.effect, texture: { ...res.effect.texture, items: [createTexture('noise', { id: 't' })] } };
    const changes = editChanges(res, edited);
    expect(changes).toHaveLength(2);
    expect(changes.find(c => c.effectId === 'copy')).toEqual({ effectId: 'copy', before: null, after: edited });
  });
});

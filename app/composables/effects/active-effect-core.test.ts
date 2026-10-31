/**
 * Pure parts of `useActiveEffect`: placeholder key, element ids per layer,
 * representative chaser and how an edit becomes one undo step.
 */
import { describe, expect, it } from 'vitest';
import { createEffect, createTexture } from '~/utils/effects/defaults';
import { resolveEffectForEdit } from '~/utils/effects/effect-identity';
import { Fixture } from '~/utils/engine/core/fixture';
import { editChanges, layerElementIds, panelEffectKey, representativeChaser, sameElementIds } from './active-effect-core';

describe('panelEffectKey', () => {
  it('uses the effect id when an effect exists', () => {
    expect(panelEffectKey(createEffect('color', [1], 'e1'), 'color', [1])).toBe('e1');
  });

  it('is a stable placeholder per category and selection otherwise', () => {
    expect(panelEffectKey(null, 'color', [2, 1, 1])).toBe(panelEffectKey(null, 'color', [1, 2]));
    expect(panelEffectKey(null, 'color', [1])).not.toBe(panelEffectKey(null, 'intensity', [1]));
  });
});

describe('layerElementIds', () => {
  it('reports step indices and item ids', () => {
    const e = createEffect('color', [1], 'e1');
    e.texture.items.push(createTexture('noise', { id: 't1' }));
    expect(layerElementIds(e, { stepsCount: 3 })).toEqual({ steps: ['0', '1', '2'], motion: [], texture: ['t1'] });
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
    const e = createEffect('color', [1], 'e1');
    const res = resolveEffectForEdit([e], 'color', [1])!;
    const edited = { ...res.effect, texture: { ...res.effect.texture, items: [createTexture('noise', { id: 't' })] } };
    expect(editChanges(res, edited)).toEqual([{ effectId: 'e1', before: e, after: edited }]);
  });

  it('returns nothing for an unchanged existing effect', () => {
    const e = createEffect('color', [1], 'e1');
    const res = resolveEffectForEdit([e], 'color', [1])!;
    expect(editChanges(res, res.effect)).toEqual([]);
  });

  it('folds the edit into the created effect (one undo step with the split)', () => {
    const e = createEffect('color', [1, 2], 'e1');
    const res = resolveEffectForEdit([e], 'color', [1], () => 'copy')!;
    const edited = { ...res.effect, texture: { ...res.effect.texture, items: [createTexture('noise', { id: 't' })] } };
    const changes = editChanges(res, edited);
    expect(changes).toHaveLength(2);
    expect(changes.find(c => c.effectId === 'copy')).toEqual({ effectId: 'copy', before: null, after: edited });
  });
});

// @vitest-environment node
/**
 * `SetEffect` rebase with the texture features: the new texture fields
 * (unit, cells, arrow, mode, shape, offset) merge field by field like every
 * other texture field, so a remote change of one survives a local change of
 * another; old snapshots without them rebase unchanged.
 */
import { describe, expect, it } from 'vitest';
import { createTexture } from '~/utils/effects/defaults';
import type { Effect, Texture } from '~/utils/effects/types';
import { rebaseChange } from '../index';
import { eff, stateWithEffects } from './test-state';

/** `SetEffect` payload. */
const setEffect = (effectId: string, before: Effect | null, after: Effect | null) => ({ effectId, before, after, description: 'Edit Effect' });

/** Effect A with one wave `t1` with extra fields. */
const withWave = (extra: Partial<Texture> = {}) => {
  const base = eff('A');
  return { ...base, texture: { ...base.texture, items: [createTexture('strobe', { id: 't1', ...extra })] } };
};

describe('SetEffect with texture features', () => {
  it('local shape + remote cells unit → both survive', () => {
    const cells = { shape: 'hex' as const, origin: { x: 0.5, y: 0.5 }, size: 0.2 };
    const res = rebaseChange(
      { type: 'SetEffect', payload: setEffect('A', withWave(), withWave({ shape: 'soft' })) },
      stateWithEffects([withWave({ unit: 'cells', cells })]),
    );
    expect(res.conflicts).toEqual([]);
    expect((res.payload as { after: Effect }).after).toEqual(withWave({ shape: 'soft', unit: 'cells', cells }));
  });

  it('local arrow + remote offset → both survive', () => {
    const arrow = { from: { x: 0.1, y: 0.5 }, to: { x: 0.4, y: 0.5 } };
    const res = rebaseChange(
      { type: 'SetEffect', payload: setEffect('A', withWave(), withWave({ arrow })) },
      stateWithEffects([withWave({ offset: 'direction' })]),
    );
    expect(res.conflicts).toEqual([]);
    expect((res.payload as { after: Effect }).after).toEqual(withWave({ arrow, offset: 'direction' }));
  });

  it('old snapshots without the new fields rebase unchanged', () => {
    const res = rebaseChange(
      { type: 'SetEffect', payload: setEffect('A', withWave(), withWave({ params: { flash: 0.5, scatter: 0 } })) },
      stateWithEffects([withWave()]),
    );
    expect((res.payload as { after: Effect }).after).toEqual(withWave({ params: { flash: 0.5, scatter: 0 } }));
  });
});

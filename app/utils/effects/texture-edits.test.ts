/** Pure edits of the texture features (`texture-edits.ts`). */
import { describe, expect, it } from 'vitest';
import { createEffect, createTexture } from './defaults';
import { patchTexture, setTextureCellShape, setTextureUnit, setWaveOffset } from './texture-edits';

/** Effect with one texture `t`. */
function effect(kind: 'noise' | 'strobe' = 'noise') {
  const e = createEffect('intensity', 'texture', ['a'], 'e');
  e.texture.items = [createTexture(kind, { id: 't' })];
  return e;
}
const points = [{ x: 0, y: 0 }, { x: 0.8, y: 0.4 }];

describe('texture edits', () => {
  it('Cells creates a grid over the rig once and keeps it', () => {
    const cells = setTextureUnit(effect(), 't', 'cells', points);
    const grid = cells.texture.items[0]!.cells!;
    expect(grid).toEqual({ shape: 'squares', origin: { x: 0.4, y: 0.2 }, size: expect.closeTo(0.2) });
    const back = setTextureUnit(cells, 't', 'pixel', points);
    expect('unit' in back.texture.items[0]!).toBe(false);
    expect(back.texture.items[0]!.cells).toBe(grid);
    expect(setTextureCellShape(back, 't', 'voronoi', points).texture.items[0]!.cells!.shape).toBe('voronoi');
  });

  it('Direction stores the default arrow; other offsets keep the arrow', () => {
    const dir = setWaveOffset(effect('strobe'), 't', 'direction', points);
    const arrow = dir.texture.items[0]!.arrow!;
    expect(arrow.from).toEqual({ x: 0.4, y: 0.2 });
    const none = setWaveOffset(dir, 't', 'none', points);
    expect(none.texture.items[0]!.arrow).toBe(arrow);
    expect('arrow' in setWaveOffset(effect('strobe'), 't', 'random', points).texture.items[0]!).toBe(false);
  });

  it('patchTexture drops keys set to undefined', () => {
    const e = setTextureUnit(effect(), 't', 'fixture', points);
    const next = patchTexture(e, 't', { unit: undefined, presetId: 'candle' });
    expect('unit' in next.texture.items[0]!).toBe(false);
    expect(next.texture.items[0]!.presetId).toBe('candle');
    expect(patchTexture(e, 'missing', { unit: 'all' })).toBe(e);
  });
});

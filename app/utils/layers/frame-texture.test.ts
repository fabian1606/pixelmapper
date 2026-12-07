/**
 * Frame coordinates of the texture features: the arrow ends map as points,
 * the cells grid origin as a point and its size as a length (rotation kept),
 * and textures without the new fields stay without them.
 */
import { describe, expect, it } from 'vitest';
import { createEffect, createTexture } from '~/utils/effects/defaults';
import { createFrameResolver, mapEffect } from './frame';
import { fixture } from './test-helpers';

describe('mapEffect (texture features)', () => {
  // Frame x 0.2 … 0.6, y 0.2 … 0.4: w 0.4, h 0.2, scale 0.4.
  const src = [fixture(1, 0.2, 0.2, []), fixture(2, 0.6, 0.4, [])];

  /** Effect with a noise arrow, a cells wave and a plain sparkle. */
  function effect() {
    const e = createEffect('intensity', 'texture', [1, 2], 'e');
    e.texture.items = [
      createTexture('noise', { arrow: { from: { x: 0.2, y: 0.2 }, to: { x: 0.6, y: 0.4 } } }),
      createTexture('strobe', { unit: 'cells', cells: { shape: 'hex', origin: { x: 0.4, y: 0.3 }, size: 0.2, angle: 0.5 } }),
      createTexture('sparkle'),
    ];
    return e;
  }

  it('maps the arrow per axis and the cell size by the longer side', () => {
    const e = effect();
    mapEffect(e, createFrameResolver(src), 'to-frame');
    const [noise, wave, sparkle] = e.texture.items;
    expect(noise!.arrow!.from).toEqual({ x: expect.closeTo(0), y: expect.closeTo(0) });
    expect(noise!.arrow!.to).toEqual({ x: expect.closeTo(1), y: expect.closeTo(1) });
    expect(wave!.cells!.origin).toEqual({ x: expect.closeTo(0.5), y: expect.closeTo(0.5) });
    expect(wave!.cells!.size).toBeCloseTo(0.5);
    expect(wave!.cells!.angle).toBe(0.5);
    expect(wave!.cells!.shape).toBe('hex');
    expect('arrow' in sparkle! || 'cells' in sparkle! || 'area' in sparkle!).toBe(false);
  });

  it('applies onto another rig (the grid and arrow follow the rig)', () => {
    const e = effect();
    mapEffect(e, createFrameResolver(src), 'to-frame');
    // Target twice as large: x 0 … 0.8, y 0 … 0.4 (scale 0.8).
    mapEffect(e, createFrameResolver([fixture(3, 0, 0, []), fixture(4, 0.8, 0.4, [])]), 'from-frame');
    const [noise, wave] = e.texture.items;
    expect(noise!.arrow!.to).toEqual({ x: expect.closeTo(0.8), y: expect.closeTo(0.4) });
    expect(wave!.cells!.origin).toEqual({ x: expect.closeTo(0.4), y: expect.closeTo(0.2) });
    expect(wave!.cells!.size).toBeCloseTo(0.4);
  });
});

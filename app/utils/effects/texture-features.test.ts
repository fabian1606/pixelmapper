/** Effective values of the texture features (absent fields = today's behaviour). */
import { describe, expect, it } from 'vitest';
import { createTexture } from './defaults';
import {
  arrowLength, arrowOverRig, cellShapeOf, defaultCells, driftOf, effectiveArrow, noisePatchSize,
  sparkleModeOf, unitOf, usesArrow, usesCells, waveOffsetOf, waveShapeOf,
} from './texture-features';

describe('texture feature defaults', () => {
  it('reads absent fields as today', () => {
    const noise = createTexture('noise');
    const wave = createTexture('strobe');
    expect(unitOf(noise)).toBe('pixel');
    expect(sparkleModeOf(createTexture('sparkle'))).toBe('flash');
    expect(waveShapeOf(wave)).toBe('hard');
    expect(waveOffsetOf(wave)).toBe('none');
    expect(driftOf(noise)).toBe(0);
    expect(cellShapeOf(noise)).toBe('squares');
    expect(usesCells(noise)).toBe(false);
  });

  it('derives an absent wave offset from scatter (old strobes keep their random phases)', () => {
    expect(waveOffsetOf(createTexture('strobe', { params: { scatter: 0.4 } }))).toBe('random');
    expect(waveOffsetOf(createTexture('strobe', { params: { scatter: 0.4 }, offset: 'none' }))).toBe('none');
  });

  it('shows the arrow only where it does something', () => {
    expect(usesArrow(createTexture('noise'))).toBe(false);
    expect(usesArrow(createTexture('noise', { params: { coherence: 0.5 } }))).toBe(true);
    expect(usesArrow(createTexture('strobe', { offset: 'direction' }))).toBe(true);
    expect(usesArrow(createTexture('strobe'))).toBe(false);
    expect(usesArrow(createTexture('sparkle'))).toBe(false);
  });

  it('builds default arrows and grids over the rig', () => {
    const points = [{ x: 0.2, y: 0.4 }, { x: 0.6, y: 0.4 }];
    // Noise without an arrow: today's patch size from the coherence.
    const noise = effectiveArrow(createTexture('noise', { params: { coherence: 1 } }), points);
    expect(noise.from).toEqual({ x: 0.4, y: 0.4 });
    expect(arrowLength(noise)).toBeCloseTo(noisePatchSize(1));
    expect(noisePatchSize(1)).toBeCloseTo(0.4);
    expect(noisePatchSize(0)).toBeCloseTo(1 / 8);
    // Wave: a quarter of the rig.
    expect(arrowLength(effectiveArrow(createTexture('strobe'), points))).toBeCloseTo(0.1);
    // Grid: centered, a quarter of the longer side.
    expect(defaultCells(points, 'hex')).toEqual({ shape: 'hex', origin: { x: 0.4, y: 0.4 }, size: expect.closeTo(0.1) });
    // Preset arrow: centered on the rig.
    const up = arrowOverRig(points, -Math.PI / 2, 0.5);
    expect(up.from.x).toBeCloseTo(0.4);
    expect(up.to.y).toBeLessThan(up.from.y);
    expect(arrowLength(up)).toBeCloseTo(0.2);
  });
});

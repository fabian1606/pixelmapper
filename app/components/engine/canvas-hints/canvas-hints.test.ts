/**
 * Canvas hint geometry (plan M4): which params get canvas handles and how
 * pointer positions map to point / radius values. The modifier canvas
 * handles component was removed with the modifier UI (effect-editor
 * Phase 1, D2); the pure geometry stays for reuse.
 */
import { describe, expect, it } from 'vitest';
import type { ParamSchema } from '@pixelmapper/extension-api';
import { collectCanvasHandles, pointFromPointer, radiusFromPointer } from './canvas-hint-geometry';

/** Four corner points plus a size ring around the first one. */
const SCHEMA: ParamSchema = [
  { key: 'a', type: 'point', label: 'Corner A', default: { x: 0.1, y: 0.1 }, ui: { canvas: 'point', label: 'A', color: '#ff0000' } },
  { key: 'b', type: 'point', label: 'Corner B', default: { x: 0.9, y: 0.1 }, ui: { canvas: 'point' } },
  { key: 'c', type: 'point', label: 'Hidden', default: { x: 0.5, y: 0.5 }, tier: 'hidden', ui: { canvas: 'point' } },
  { key: 'd', type: 'point', label: 'Card only', default: { x: 0.5, y: 0.5 } },
  { key: 'size', type: 'number', label: 'Size', min: 0.05, max: 0.5, default: 0.2, ui: { canvas: 'radius', anchor: 'a' } },
];

describe('canvas hint geometry', () => {
  it('collects visible hinted params, rings first', () => {
    const hs = collectCanvasHandles(SCHEMA, { a: { x: 0.3, y: 0.4 } }, 'none');
    expect(hs.map(h => `${h.kind}:${h.key}`)).toEqual(['radius:size', 'point:a', 'point:b']);
    expect(hs[0]).toMatchObject({ center: { x: 0.3, y: 0.4 }, radius: 0.2 });
    expect(hs[1]).toMatchObject({ label: 'A', color: '#ff0000' });
    expect(hs[2]).toMatchObject({ label: 'Corner B', value: { x: 0.9, y: 0.1 } });
  });

  it('clamps and snaps points, measures radii in world-x units', () => {
    expect(pointFromPointer({ x: -0.2, y: 1.4 })).toEqual({ x: 0, y: 1 });
    expect(pointFromPointer({ x: 0.497, y: 0.3 }, { xs: [0.5], ys: [], tolX: 0.006, tolY: 0.012 })).toEqual({ x: 0.5, y: 0.3 });
    // aspect 2: 0.1 of the height = 0.05 of the width.
    expect(radiusFromPointer({ x: 0.5, y: 0.5 }, { x: 0.5, y: 0.6 }, 2, 0, 1)).toBeCloseTo(0.05);
    expect(radiusFromPointer({ x: 0.5, y: 0.5 }, { x: 0.5, y: 0.5 }, 2, 0.05, 1)).toBe(0.05);
  });
});

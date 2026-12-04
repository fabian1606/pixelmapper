/**
 * Rows of an expanded layer: one per part (category) with the category's
 * icon and name, a values summary or the element kinds, and
 * the first element a click selects.
 */
import { describe, expect, it } from 'vitest';
import type { LayerContent } from '~/utils/layers/types';
import { createEffect, createMotionSegment, createTexture } from '~/utils/effects/defaults';
import { layerContentRows } from './layer-content-rows';
import { getCategoryIcon } from './preset-rows';

describe('layerContentRows', () => {
  it('is empty without content', () => {
    expect(layerContentRows(undefined)).toEqual([]);
  });

  it('gives one row per values part: colour names, else a value summary; always the category icon', () => {
    const content: LayerContent = {
      layer: 'steps',
      parts: [
        { category: 'color', values: { steps: [{ RED: 255, GREEN: 0, BLUE: 0 }, { RED: 0, GREEN: 0, BLUE: 255 }], chaser: {} as never } },
        { category: 'dimmer', values: { steps: [{ DIMMER: 128 }], chaser: {} as never } },
      ],
    };
    const [color, dimmer] = layerContentRows(content);
    expect(color).toMatchObject({ category: 'color', label: 'Color', firstElementId: '0', layer: 'steps' });
    expect(color!.icon).toBe(getCategoryIcon('color'));
    expect(dimmer).toMatchObject({ category: 'dimmer', label: 'Dimmer', icon: getCategoryIcon('dimmer') });
  });

  it('names a motion part by its element kinds in timeline order; the first element is the click target', () => {
    const intensity = createEffect('intensity', 'motion', []);
    const late = createMotionSegment('rotate', { start: 0.5, end: 1 });
    const early = createMotionSegment('travel', { start: 0, end: 0.5 });
    intensity.motion.items = [late, early];
    const color = createEffect('color', 'motion', []);
    const rows = layerContentRows({ layer: 'motion', parts: [{ category: 'dimmer', effect: intensity }, { category: 'color', effect: color }] });
    expect(rows.map(r => r.label)).toEqual(['Dimmer', 'Color']);
    expect(rows[0]!.firstElementId).toBe(early.id);
    expect(rows[1]!.firstElementId).toBeNull();
  });

  it('names a texture part by its kinds', () => {
    const effect = createEffect('intensity', 'texture', []);
    const t = createTexture('sparkle');
    effect.texture.items = [t];
    const [row] = layerContentRows({ layer: 'texture', parts: [{ category: 'dimmer', effect }] });
    expect(row).toMatchObject({ layer: 'texture', firstElementId: t.id });
  });
});

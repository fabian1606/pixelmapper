/**
 * Suggested layer names (UX rule O4).
 */
import { describe, expect, it } from 'vitest';
import { createEffect, createMotionSegment, createTexture } from '~/utils/effects/defaults';
import type { StopValues } from '~/utils/effects/types';
import type { PresetCategoryType } from '~/utils/engine/preset-types';
import { colorName, suggestLayerName } from './naming';
import { chaser } from './test-helpers';
import type { LayerContent } from './types';

/** Values content with the given steps. */
function values(steps: StopValues[], category: PresetCategoryType = 'color'): LayerContent {
  const { stepValues: _ignored, ...timing } = chaser(steps.map(() => 0));
  return { layer: 'steps', parts: [{ category, values: { steps, chaser: timing } }] };
}

describe('colorName', () => {
  it('names mixed emitter colors', () => {
    expect(colorName({ RED: 255, GREEN: 0, BLUE: 0 })).toBe('Red');
    expect(colorName({ RED: 255, GREEN: 255, BLUE: 0 })).toBe('Yellow');
    expect(colorName({ RED: 0, GREEN: 0, BLUE: 255 })).toBe('Blue');
    expect(colorName({ RED: 255, GREEN: 0, BLUE: 255 })).toBe('Magenta');
    expect(colorName({ RED: 255, GREEN: 128, BLUE: 0 })).toBe('Orange');
    expect(colorName({ RED: 200, GREEN: 200, BLUE: 200 })).toBe('White');
    expect(colorName({ WHITE: 255 })).toBe('White');
    expect(colorName({ RED: 0, GREEN: 0, BLUE: 0 })).toBe('Off');
    expect(colorName({ COLOR_WHEEL: 30 })).toBeNull();
  });
});

describe('suggestLayerName', () => {
  it('uses color names of the steps', () => {
    expect(suggestLayerName(values([{ RED: 255, BLUE: 0 }]), [])).toBe('Red');
    expect(suggestLayerName(values([{ RED: 255, BLUE: 0 }, { RED: 0, BLUE: 255 }]), [])).toBe('Red/Blue');
    expect(suggestLayerName(values([{ RED: 255 }, { RED: 255 }, { BLUE: 255 }, { RED: 255 }]), [])).toBe('Red/Blue');
  });

  it('names a gradient step by its stops', () => {
    const c = values([{ RED: 0 }]);
    if (c.layer !== 'steps') throw new Error('unreachable');
    c.parts[0]!.values.gradients = [{ stepIndex: 0, from: { x: 0, y: 0 }, to: { x: 1, y: 0 }, stops: [{ pos: 0, values: { RED: 255 } }, { pos: 1, values: { GREEN: 255 } }] }];
    expect(suggestLayerName(c, [])).toBe('Red/Green');
  });

  it('falls back to the category', () => {
    expect(suggestLayerName(values([{ DIMMER: 128 }], 'dimmer'), [])).toBe('Dimmer');
    expect(suggestLayerName(values([{ COLOR_WHEEL: 30 }]), [])).toBe('Color');
  });

  it('names a multi-category values layer by its colour part, else the first category', () => {
    const dim = values([{ DIMMER: 255 }], 'dimmer');
    const red = values([{ RED: 255 }]);
    if (dim.layer !== 'steps' || red.layer !== 'steps') throw new Error('unreachable');
    expect(suggestLayerName({ layer: 'steps', parts: [dim.parts[0]!, red.parts[0]!] }, [])).toBe('Red');
    const beam = values([{ ZOOM: 10 }], 'beam');
    if (beam.layer !== 'steps') throw new Error('unreachable');
    expect(suggestLayerName({ layer: 'steps', parts: [dim.parts[0]!, beam.parts[0]!] }, [])).toBe('Dimmer');
  });

  it('uses the kind of the first element over all parts of a multi-category motion', () => {
    const a = createEffect('color', 'motion', [], 'a');
    a.motion.items = [createMotionSegment('rotate', { start: 0.5 })];
    const b = createEffect('intensity', 'motion', [], 'b');
    b.motion.items = [createMotionSegment('expand', { start: 0 })];
    expect(suggestLayerName({ layer: 'motion', parts: [{ category: 'color', effect: a }, { category: 'dimmer', effect: b }] }, [])).toBe('Expand');
  });

  it('uses the kind of the first element for motion and texture', () => {
    const m = createEffect('color', 'motion', [], 'm');
    m.motion.items = [createMotionSegment('rotate', { start: 0.5 }), createMotionSegment('travel', { start: 0 })];
    expect(suggestLayerName({ layer: 'motion', parts: [{ category: 'color', effect: m }] }, [])).toBe('Travel');
    const t = createEffect('color', 'texture', [], 't');
    t.texture.items = [createTexture('sparkle')];
    expect(suggestLayerName({ layer: 'texture', parts: [{ category: 'color', effect: t }] }, [])).toBe('Sparkle');
    expect(suggestLayerName({ layer: 'texture', parts: [{ category: 'color', effect: createEffect('color', 'texture', [], 'x') }] }, [])).toBe('Texture');
  });

  it('names the stored kind `strobe` "Wave"', () => {
    const t = createEffect('intensity', 'texture', [], 'w');
    t.texture.items = [createTexture('strobe')];
    expect(suggestLayerName({ layer: 'texture', parts: [{ category: 'dimmer', effect: t }] }, [])).toBe('Wave');
  });

  it('appends a number on collision', () => {
    expect(suggestLayerName(values([{ RED: 255 }]), ['red'])).toBe('Red 2');
    expect(suggestLayerName(values([{ RED: 255 }]), ['Red', 'Red 2'])).toBe('Red 3');
  });
});

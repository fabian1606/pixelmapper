// @vitest-environment node
/**
 * GRADIENT group helpers (approved UX S-B): stop bar geometry, the selected
 * stop's color for the color input and the faders of its other types.
 */
import { describe, expect, it } from 'vitest';
import { barPosition, hasRgb, rgbPatch, stopFaderTypes, stopLeft, stopRgb, typeLabel } from './gradient-panel';

describe('stop bar geometry', () => {
  it('maps client x to 0–1 inside the 6 px insets, clamped', () => {
    const rect = { left: 100, width: 212 };
    expect(barPosition(106, rect)).toBe(0);
    expect(barPosition(206, rect)).toBe(0.5);
    expect(barPosition(306, rect)).toBe(1);
    expect(barPosition(0, rect)).toBe(0);
    expect(barPosition(999, rect)).toBe(1);
    expect(barPosition(5, { left: 0, width: 4 })).toBe(0);
    expect(stopLeft(0.5)).toBe('calc(6px + 0.5 * (100% - 12px))');
  });
});

describe('stop values', () => {
  it('reads and writes RGB for the color input', () => {
    expect(hasRgb({ RED: 0 })).toBe(true);
    expect(hasRgb({ DIMMER: 255 })).toBe(false);
    expect(stopRgb({ RED: 255, GREEN: 51 })).toEqual({ r: 1, g: 0.2, b: 0 });
    expect(rgbPatch({ r: 1, g: 0.5, b: -1 })).toEqual({ RED: 255, GREEN: 128, BLUE: 0 });
  });

  it('gives faders for the other blendable types only', () => {
    expect(stopFaderTypes({ RED: 1, GREEN: 2, BLUE: 3, WHITE: 4, AMBER: 5, COLOR_WHEEL: 9 })).toEqual(['AMBER', 'WHITE']);
    expect(stopFaderTypes({ DIMMER: 200 })).toEqual(['DIMMER']);
    expect(typeLabel('COLOR_TEMP')).toBe('Color temp');
  });
});

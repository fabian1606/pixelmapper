/**
 * Element blend modes: defaults per layer, offered choices and when the
 * Blend control applies (an overlapping element in a lower row).
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_ELEMENT_BLEND, ELEMENT_BLEND_ID, ELEMENT_BLEND_OPTIONS, elementBlend, overlapsOtherRow } from './element-blend';

describe('elementBlend', () => {
  it('falls back to the layer default when absent or not offered', () => {
    expect(elementBlend('motion', {})).toBe('add');
    expect(elementBlend('texture', {})).toBe('multiply');
    expect(elementBlend('motion', { blend: 'subtract' })).toBe('subtract');
    expect(elementBlend('texture', { blend: 'add' })).toBe('multiply');
    expect(elementBlend('texture', { blend: 'max' })).toBe('max');
  });

  it('offers the default first and only modes with a wire id', () => {
    for (const layer of ['motion', 'texture'] as const) {
      expect(ELEMENT_BLEND_OPTIONS[layer][0]!.value).toBe(DEFAULT_ELEMENT_BLEND[layer]);
      for (const o of ELEMENT_BLEND_OPTIONS[layer]) expect(ELEMENT_BLEND_ID[o.value]).toBeTypeOf('number');
    }
  });
});

describe('overlapsOtherRow', () => {
  const items = [
    { id: 'a', start: 0, end: 0.5, row: 0 },
    { id: 'b', start: 0.25, end: 1, row: 1 },
    { id: 'c', start: 0.5, end: 1, row: 0 },
  ];

  it('is true only with an element overlapping in time in another row', () => {
    expect(overlapsOtherRow(items, items[0]!)).toBe(true);
    expect(overlapsOtherRow(items, items[2]!)).toBe(true);
    expect(overlapsOtherRow(items, items[1]!)).toBe(true); // bottom row: elements above
    expect(overlapsOtherRow(items, { id: 'd', start: 0, end: 0.25, row: 0 })).toBe(false); // ends where b starts (touching edges do not overlap)
  });
});

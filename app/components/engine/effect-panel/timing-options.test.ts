/** Typed and picked beat lengths of the timing row. */
import { describe, expect, it } from 'vitest';
import { formatBeats, parseBeats } from './timing-options';

describe('parseBeats', () => {
  it('accepts numbers and fractions', () => {
    expect(parseBeats('32')).toBe(32);
    expect(parseBeats(' 2,5 ')).toBe(2.5);
    expect(parseBeats('1/4')).toBe(0.25);
  });

  it('rejects empty, zero, negative and garbage', () => {
    for (const t of ['', '0', '-1', 'abc', '1/0']) expect(parseBeats(t)).toBeNull();
  });
});

describe('formatBeats', () => {
  it('uses option labels, else the rounded number', () => {
    expect(formatBeats(0.25)).toBe('1/4');
    expect(formatBeats(12)).toBe('12');
    expect(formatBeats(1 / 3)).toBe('0.333');
  });
});

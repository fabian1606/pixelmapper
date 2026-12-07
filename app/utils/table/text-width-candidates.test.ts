// @vitest-environment node
/** Widest-text candidate search behind the width rows of windowed tables. */
import { describe, expect, it } from 'vitest';
import type { TextMeasurer } from './text-width-candidates';
import { createWidestTextCollector, normalizeCellText, selectWidestTexts } from './text-width-candidates';

/** Fake font: per-char widths; `exact` adds a kerning term the estimate misses. */
function fakeMeasurer(kern: (s: string) => number = () => 0): TextMeasurer & { exactCalls: number } {
  const w = (c: string) => (c === 'W' ? 12 : c === 'i' || c === '1' ? 3 : c === ' ' ? 4 : 7);
  const est = (s: string) => [...normalizeCellText(s)].reduce((a, c) => a + w(c), 0);
  const m = {
    exactCalls: 0,
    estimate: est,
    exact(s: string) { m.exactCalls++; return est(s) + kern(s); },
  };
  return m;
}

describe('normalizeCellText', () => {
  it('collapses whitespace like white-space: nowrap', () => {
    expect(normalizeCellText('  a \t b  ')).toBe('a b');
    expect(normalizeCellText('ab')).toBe('ab');
  });
});

describe('selectWidestTexts', () => {
  it('finds the widest text, not the longest', () => {
    expect(selectWidestTexts(['iiiiiiii', 'WWW', 'abc'], fakeMeasurer())[0]).toBe('WWW');
  });

  it('returns near-ties and drops clearly narrower texts', () => {
    // Exact widths: 'WW' 24, 'aaab' 28, 'aaaa' 28, 'aaa' 21 (> 1px narrower).
    const r = selectWidestTexts(['WW', 'aaab', 'aaaa', 'aaa', 'i'], fakeMeasurer());
    expect(r.sort()).toEqual(['aaaa', 'aaab']);
  });

  it('lets exact widths decide within the estimate margin', () => {
    // 'abc' and 'abd' estimate equal; exact kerning makes 'abd' wider.
    const m = fakeMeasurer((s) => (s === 'abd' ? 2 : 0));
    expect(selectWidestTexts(['abc', 'abd', 'a'], m, { tolerance: 0.5 })).toEqual(['abd']);
  });

  it('deduplicates and handles empty input', () => {
    expect(selectWidestTexts(['x', 'x', 'x'], fakeMeasurer())).toEqual(['x']);
    expect(selectWidestTexts([], fakeMeasurer())).toEqual([]);
  });

  it('bounds exact measurements for huge inputs with many ties', () => {
    const m = fakeMeasurer();
    const values = Array.from({ length: 50_000 }, (_, i) => `Fixture ${String(i).padStart(5, '0')}`);
    const r = selectWidestTexts(values, m, { maxExact: 64, maxResult: 4 });
    expect(r.length).toBe(4);
    expect(m.exactCalls).toBeLessThanOrEqual(64);
  });

  it('a late wider value still wins after pruning', () => {
    const values = Array.from({ length: 10_000 }, (_, i) => `a${i % 10}`);
    values.push('WWWWWWWW');
    expect(selectWidestTexts(values, fakeMeasurer(), { maxExact: 8 })[0]).toBe('WWWWWWWW');
  });

  it('collector form equals the iterable form', () => {
    const m = fakeMeasurer();
    const c = createWidestTextCollector(m);
    for (const v of ['ab', 'WWi', 'a']) c.add(v);
    expect(c.result()).toEqual(selectWidestTexts(['ab', 'WWi', 'a'], m));
  });
});

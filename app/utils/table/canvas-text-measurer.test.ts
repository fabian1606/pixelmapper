// @vitest-environment node
/** Canvas measurer: per-char + pair-kerning estimate vs. shaped width. */
import { describe, expect, it } from 'vitest';
import { createCanvasTextMeasurer } from './canvas-text-measurer';

/** Fake 2D context: chars 10px ('i' 4px), pair "AV" kerns by -3px. */
function fakeContext() {
  const ctx = {
    font: '',
    calls: 0,
    measureText(s: string) {
      ctx.calls++;
      let w = 0;
      for (let i = 0; i < s.length; i++) {
        w += s[i] === 'i' ? 4 : 10;
        if (i > 0 && s[i - 1] === 'A' && s[i] === 'V') w -= 3;
      }
      return { width: w } as TextMetrics;
    },
  };
  return ctx;
}

describe('createCanvasTextMeasurer', () => {
  it('estimates pair-kerned text exactly', () => {
    const m = createCanvasTextMeasurer('12px x', () => fakeContext());
    expect(m.estimate('AVA')).toBe(27);
    expect(m.exact('AVA')).toBe(27);
    expect(m.estimate('ii')).toBe(8);
  });

  it('collapses whitespace like white-space: nowrap', () => {
    const m = createCanvasTextMeasurer('12px x', () => fakeContext());
    expect(m.estimate('  a   b  ')).toBe(m.exact('a b'));
    expect(m.exact('  a   b  ')).toBe(30);
    expect(m.estimate('   ')).toBe(0);
  });

  it('caches measurements', () => {
    const ctx = fakeContext();
    const m = createCanvasTextMeasurer('12px x', () => ctx);
    m.estimate('abcabc');
    const calls = ctx.calls;
    m.estimate('abcabc');
    m.estimate('cbacba');
    expect(ctx.calls).toBeLessThanOrEqual(calls + 3); // only new pairs
  });

  it('shapes complex scripts exactly instead of estimating', () => {
    const ctx = fakeContext();
    const m = createCanvasTextMeasurer('12px x', () => ctx);
    expect(m.estimate('日本')).toBe(20);
  });
});

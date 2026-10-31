/** Span labels of the strength curve. */
import { describe, expect, it } from 'vitest';
import { createLayerTiming } from '~/utils/effects/defaults';
import { spanLabels } from './span-labels';

describe('spanLabels', () => {
  it('labels a span in Bar.Beat with the duration in bars', () => {
    const timing = createLayerTiming({ beatValue: 32 });
    expect(spanLabels(timing, 0.625, 1)).toEqual({ start: '6.1', end: '9.1', length: '3 bars' });
  });

  it('uses beats for short spans and includes the offset', () => {
    const timing = createLayerTiming({ beatValue: 8, beatOffset: 1 });
    expect(spanLabels(timing, 0, 0.25)).toEqual({ start: '1.2', end: '1.4', length: '2 beats' });
  });

  it('uses seconds in time mode', () => {
    const timing = createLayerTiming({ mode: 'time', timeMs: 4000 });
    expect(spanLabels(timing, 0, 0.5).length).toBe('2.0s');
  });
});

/**
 * Labels of an element's span in its layer (strength curve, approved UX
 * 3B: "labelled Bar.Beat at both ends"): start and end as Bar.Beat (time
 * mode: seconds) including the layer offset, and the duration in bars or
 * beats ("3 bars", "2 beats"; time mode "1.5s").
 */
import { BEATS_PER_BAR, formatBarBeat, formatSeconds } from '~/utils/effects/timeline-units';
import type { LayerTiming } from '~/utils/effects/types';

/** Start, end and length labels of the span `start..end` (progress 0–1). */
export function spanLabels(timing: LayerTiming, start: number, end: number): { start: string; end: string; length: string } {
  const { speed } = timing;
  if (speed.mode === 'time') {
    return {
      start: formatSeconds(start * speed.timeMs),
      end: formatSeconds(end * speed.timeMs),
      length: formatSeconds((end - start) * speed.timeMs),
    };
  }
  const len = speed.beatValue;
  const offset = speed.beatOffset || 0;
  const beats = (end - start) * len;
  const round = (v: number) => Math.round(v * 100) / 100;
  const length = beats >= BEATS_PER_BAR && Math.abs(beats / BEATS_PER_BAR - Math.round(beats / BEATS_PER_BAR)) < 1e-6
    ? `${round(beats / BEATS_PER_BAR)} bar${beats === BEATS_PER_BAR ? '' : 's'}`
    : `${round(beats)} beat${beats === 1 ? '' : 's'}`;
  return { start: formatBarBeat(offset + start * len), end: formatBarBeat(offset + end * len), length };
}

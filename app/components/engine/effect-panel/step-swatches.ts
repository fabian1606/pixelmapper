/**
 * Swatch colors of the step chips (approved UX "Chips": color swatch +
 * number), so chip and timeline block match. Color: RGB (+ white) of the
 * first fixture with RGB channels; intensity: grey level of the first
 * dimmer; other categories have no swatch.
 */
import type { ChannelCategoryKey } from '~/utils/engine/channel-categories';
import type { Fixture } from '~/utils/engine/core/fixture';

/** Step value i of a chaser (padded with the last value, like the engine). */
function stepValue(values: readonly number[], i: number): number {
  return values[Math.min(i, values.length - 1)] ?? 0;
}

/** CSS color per step (null = no swatch). */
export function stepSwatches(fixtures: readonly Fixture[], category: ChannelCategoryKey, count: number): (string | null)[] {
  const none = Array.from({ length: count }, () => null);
  if (category === 'color') {
    const f = fixtures.find(fx => ['RED', 'GREEN', 'BLUE'].every(t => fx.channels.some(c => c.type === t)));
    if (!f) return none;
    const ch = (t: string) => f.channels.find(c => c.type === t)?.chaserConfig.stepValues ?? null;
    const [r, g, b, w] = [ch('RED'), ch('GREEN'), ch('BLUE'), ch('WHITE')];
    return none.map((_, i) => {
      const white = w ? stepValue(w, i) : 0;
      const c = (v: number[] | null) => Math.min(255, Math.round((v ? stepValue(v, i) : 0) + white));
      return `rgb(${c(r)}, ${c(g)}, ${c(b)})`;
    });
  }
  if (category === 'intensity') {
    const dimmer = fixtures.flatMap(f => f.channels).find(c => c.type === 'DIMMER');
    if (!dimmer) return none;
    return none.map((_, i) => {
      const v = Math.round(stepValue(dimmer.chaserConfig.stepValues, i));
      return `rgb(${v}, ${v}, ${v})`;
    });
  }
  return none;
}

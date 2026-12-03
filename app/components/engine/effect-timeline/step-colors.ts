/**
 * Swatch colour of every step for the timeline's steps blocks (approved T-A:
 * "steps blocks with fade ramps + colour swatch"). Read from the first
 * fixture that has channels of the category: RGB(+W) channels give the
 * colour, any other category a grey level of its first channel. Pure.
 */
import type { Fixture } from '~/utils/engine/core/fixture';
import type { ChannelType } from '~/utils/engine/types';
import { getStepGradient, gradientCss } from '~/utils/effects/gradient';
import type { Effect } from '~/utils/effects/types';

/** Value of step `i` (missing steps repeat the last value), clamped to 0–255. */
function stepValue(values: readonly number[], i: number): number {
  const v = values[Math.min(i, values.length - 1)] ?? 0;
  return Math.min(255, Math.max(0, Math.round(v)));
}

/**
 * CSS colour per step (`count` entries). `inCategory` decides which channels
 * belong to the edited category. A step with a gradient on `effect` gets its
 * gradient (`gradientCss`, approved S-B: chips and blocks show the blend),
 * so use it as a CSS `background`, not a colour.
 */
export function stepColors(
  fixtures: readonly Fixture[],
  count: number,
  inCategory: (type: ChannelType, role?: string) => boolean,
  effect?: Effect | null,
): string[] {
  const fixture = fixtures.find(f => f.channels.some(c => inCategory(c.type, c.role)));
  const channels = fixture ? fixture.channels.filter(c => inCategory(c.type, c.role)) : [];
  const byType = (t: ChannelType) => channels.find(c => c.type === t)?.chaserConfig.stepValues;
  const r = byType('RED');
  const g = byType('GREEN');
  const b = byType('BLUE');
  const w = byType('WHITE');
  const first = channels[0]?.chaserConfig.stepValues;
  return Array.from({ length: Math.max(0, count) }, (_, i) => {
    const gradient = effect ? getStepGradient(effect, i) : undefined;
    if (gradient) return gradientCss(gradient);
    if (r || g || b) {
      const white = w ? stepValue(w, i) : 0;
      const ch = (vals?: number[]) => Math.min(255, (vals ? stepValue(vals, i) : 0) + white);
      return `rgb(${ch(r)}, ${ch(g)}, ${ch(b)})`;
    }
    const v = first ? stepValue(first, i) : 128;
    return `rgb(${v}, ${v}, ${v})`;
  });
}

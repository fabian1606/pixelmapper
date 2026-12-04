/**
 * Leading swatch of a values layer (UX rule E6: "colour shows the colour
 * itself"): the RGB colour of every step of a colour layer, one hard-edged
 * band per step (multi-step = split swatch).
 */
import type { LayerContent, LayerValues } from '~/utils/layers/types';

/** Two-digit hex of a 0–255 value (clamped). */
function hex2(v: number): string {
  return Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
}

/**
 * Hex colour of one step, or null when the step names no RGB channel.
 * WHITE (RGBW fixtures) lifts all three components.
 */
export function stepColor(values: Readonly<Record<string, number>>): string | null {
  const has = ['RED', 'GREEN', 'BLUE', 'WHITE'].some(k => values[k] !== undefined);
  if (!has) return null;
  const w = values.WHITE ?? 0;
  const r = Math.max(values.RED ?? 0, w);
  const g = Math.max(values.GREEN ?? 0, w);
  const b = Math.max(values.BLUE ?? 0, w);
  return `#${hex2(r)}${hex2(g)}${hex2(b)}`;
}

/**
 * CSS `background` of the swatch of a values layer: from its colour part,
 * or null when the layer has none (not a values layer, no colour part, or
 * no step names RGB — the caller then shows the category icon). Pass the
 * resolved content.
 */
export function layerSwatchBackground(content: LayerContent | undefined): string | null {
  if (!content || content.layer !== 'steps') return null;
  const color = content.parts.find(p => p.category === 'color');
  return color ? valuesSwatch(color.values) : null;
}

/** Swatch of the steps of one colour values part (null when no step names RGB). */
export function valuesSwatch(values: LayerValues): string | null {
  const colors = values.steps.map(stepColor).filter((c): c is string => c !== null);
  if (colors.length === 0) return null;
  if (colors.length === 1) return colors[0]!;
  // Hard stops: each step gets an equal band.
  const n = colors.length;
  const stops = colors.map((c, i) => `${c} ${(i * 100) / n}% ${((i + 1) * 100) / n}%`);
  return `linear-gradient(90deg, ${stops.join(', ')})`;
}

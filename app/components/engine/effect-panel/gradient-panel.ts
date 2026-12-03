/**
 * Pure helpers of the GRADIENT group (approved UX S-B, plan §4.6): the stop
 * bar geometry, the color of the selected stop for the color input, the
 * faders for the stop's other channel types.
 */
import type { RgbColor } from '@pixelmapper/extension-api';
import { STEPPED_TYPES } from '~/utils/effects/gradient';
import type { StopValues } from '~/utils/effects/types';

// ── Stop bar geometry ────────────────────────────────────────────────────────

/** Inset of the stop positions from the bar's ends (px), so end stops stay whole. */
export const BAR_INSET_PX = 6;

/** Stop position 0–1 of a client x on a bar `rect` (clamped). */
export function barPosition(clientX: number, rect: { left: number; width: number }): number {
  const span = rect.width - 2 * BAR_INSET_PX;
  if (!(span > 0)) return 0;
  return Math.min(1, Math.max(0, (clientX - rect.left - BAR_INSET_PX) / span));
}

/** CSS `left` of a stop at `pos` on the bar. */
export function stopLeft(pos: number): string {
  return `calc(${BAR_INSET_PX}px + ${pos} * (100% - ${2 * BAR_INSET_PX}px))`;
}

// ── Values of the selected stop ──────────────────────────────────────────────

const RGB_TYPES = ['RED', 'GREEN', 'BLUE'] as const;

/** True when the stop carries RGB (the color input edits it). */
export function hasRgb(values: StopValues): boolean {
  return RGB_TYPES.some(t => typeof values[t] === 'number');
}

/** RGB of a stop, normalized 0–1 (missing channels = 0). */
export function stopRgb(values: StopValues): RgbColor {
  return { r: (values.RED ?? 0) / 255, g: (values.GREEN ?? 0) / 255, b: (values.BLUE ?? 0) / 255 };
}

/** Stop values patch of a picked color (0–255). */
export function rgbPatch(color: RgbColor): StopValues {
  const c = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 255);
  return { RED: c(color.r), GREEN: c(color.g), BLUE: c(color.b) };
}

/**
 * Channel types of a stop edited by faders: everything but RGB (the color
 * input) and the stepped types (wheel slots and presets jump to the nearest
 * stop and are not blended), in a stable order.
 */
export function stopFaderTypes(values: StopValues): string[] {
  return Object.keys(values)
    .filter(t => !(RGB_TYPES as readonly string[]).includes(t) && !STEPPED_TYPES.has(t))
    .sort();
}

/** Fader label of a channel type ("WHITE" → "White", "COLOR_TEMP" → "Color temp"). */
export function typeLabel(type: string): string {
  const s = type.toLowerCase().replace(/_/g, ' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

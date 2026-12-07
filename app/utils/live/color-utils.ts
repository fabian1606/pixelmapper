import { resolvePreset } from '~/components/engine/composables/preset-resolve';
import type { Preset } from '~/utils/engine/preset-types';
import { findPresetReferenceColor, type RecolorFixture } from '~/utils/live/preset-recolor';

export interface RGB { r: number; g: number; b: number }

/** Returns hue in 0–360, or null if the preset has no RGB color channels. */
export function getPresetDominantHue(presetId: string, savedPresets: Preset[], fixtures: readonly RecolorFixture[] = []): number | null {
  const rgb = getPresetNaturalRGB(presetId, savedPresets, fixtures);
  if (!rgb) return null;
  return rgbToHsv(rgb.r, rgb.g, rgb.b).h;
}

/**
 * The preset's natural reference color (see `findPresetReferenceColor`): the
 * anchor for color-variant shifts, the color wheel's natural position and
 * the "Preset" slot. Pass the live fixtures so RGB heads follow the fixture
 * layout; without them the snapshot order is used.
 */
export function getPresetNaturalRGB(presetId: string, savedPresets: Preset[], fixtures: readonly RecolorFixture[] = []): RGB | null {
  const preset = savedPresets.find(p => p.id === presetId);
  if (!preset) return null;
  return findPresetReferenceColor(resolvePreset(preset, savedPresets), fixtures);
}

/** hsv ∈ ([0,360], [0,1], [0,1]) → rgb ∈ [0,255]³ */
export function hsvToRgb(h: number, s: number, v: number): RGB {
  h = ((h % 360) + 360) % 360;
  s = Math.max(0, Math.min(1, s));
  v = Math.max(0, Math.min(1, v));
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  let r1 = 0, g1 = 0, b1 = 0;
  if (h < 60)        { r1 = c; g1 = x; b1 = 0; }
  else if (h < 120)  { r1 = x; g1 = c; b1 = 0; }
  else if (h < 180)  { r1 = 0; g1 = c; b1 = x; }
  else if (h < 240)  { r1 = 0; g1 = x; b1 = c; }
  else if (h < 300)  { r1 = x; g1 = 0; b1 = c; }
  else               { r1 = c; g1 = 0; b1 = x; }
  return {
    r: Math.round((r1 + m) * 255),
    g: Math.round((g1 + m) * 255),
    b: Math.round((b1 + m) * 255),
  };
}

/** rgb ∈ [0,255]³ → hsv ({ h: 0–360, s: 0–1, v: 0–1 }) */
export function rgbToHsv(r: number, g: number, b: number): { h: number; s: number; v: number } {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const d = max - min;
  const v = max;
  const s = max === 0 ? 0 : d / max;
  let h = 0;
  if (d !== 0) {
    h = max === r ? ((g - b) / d) % 6
      : max === g ? (b - r) / d + 2
      :             (r - g) / d + 4;
    h = h * 60;
    if (h < 0) h += 360;
  }
  return { h, s, v };
}

/**
 * Map an RGB to the nearest English color name. Achromatic colors (low
 * saturation or value) collapse to "White" / "Gray" / "Black". Otherwise picks
 * the closest of 12 hue buckets at 30° steps.
 */
const HUE_NAMES: { hue: number; name: string }[] = [
  { hue: 0,   name: 'Red' },
  { hue: 30,  name: 'Orange' },
  { hue: 60,  name: 'Yellow' },
  { hue: 90,  name: 'Lime' },
  { hue: 120, name: 'Green' },
  { hue: 150, name: 'Teal' },
  { hue: 180, name: 'Cyan' },
  { hue: 210, name: 'Azure' },
  { hue: 240, name: 'Blue' },
  { hue: 270, name: 'Violet' },
  { hue: 300, name: 'Magenta' },
  { hue: 330, name: 'Pink' },
];

export function colorNameFor(rgb: RGB): string {
  const { h, s, v } = rgbToHsv(rgb.r, rgb.g, rgb.b);
  if (v < 0.08) return 'Black';
  if (s < 0.12) return v > 0.85 ? 'White' : 'Gray';
  let best = HUE_NAMES[0]!;
  let bestDist = 360;
  for (const entry of HUE_NAMES) {
    const raw = Math.abs(h - entry.hue) % 360;
    const dist = Math.min(raw, 360 - raw);
    if (dist < bestDist) { bestDist = dist; best = entry; }
  }
  return best.name;
}

/**
 * N evenly spaced hues around the wheel.
 * - If a base RGB is given, slot 0 is exactly that color and the remaining
 *   slots are hue-rotated from its hue with the same saturation/value.
 * - Without a base, full saturation & value, starting at red (0°).
 */
export function autoColorPalette(n: number, base?: RGB): RGB[] {
  if (n <= 0) return [];
  if (!base) {
    return Array.from({ length: n }, (_, i) => hsvToRgb((i / n) * 360, 1, 1));
  }
  const { h, s, v } = rgbToHsv(base.r, base.g, base.b);
  // Treat low-saturation / low-value bases (gray/black) as a hint to use full vivid colours.
  const useS = s < 0.05 ? 1 : s;
  const useV = v < 0.05 ? 1 : v;
  return Array.from({ length: n }, (_, i) =>
    i === 0 ? { ...base } : hsvToRgb(h + (i / n) * 360, useS, useV),
  );
}

/** A stored color-variants entry: `null` = "use the active preset's natural RGB". */
/** A palette entry: a fixed color (optionally hidden from its section) or `null` = preset-natural. */
export type ColorEntry = (RGB & { hidden?: boolean }) | null;

/**
 * Pick the next color to append to a stored palette.
 * Strategy: collect all hues currently in use (including the preset's natural hue
 * for `null` slots), and place the new color at the midpoint of the largest gap
 * on the hue circle. Saturation/value follow the existing palette (or 1/1).
 */
export function nextAutoColor(existing: ColorEntry[], baseRGB: RGB | null): RGB {
  // Gather hues + a reference saturation/value from real entries.
  const hues: number[] = [];
  let refS = 1, refV = 1;
  let haveRef = false;
  for (const e of existing) {
    const rgb = e ?? baseRGB;
    if (!rgb) continue;
    const { h, s, v } = rgbToHsv(rgb.r, rgb.g, rgb.b);
    hues.push(((h % 360) + 360) % 360);
    if (!haveRef && (s > 0.05 || v > 0.05)) {
      refS = s < 0.05 ? 1 : s;
      refV = v < 0.05 ? 1 : v;
      haveRef = true;
    }
  }
  if (hues.length === 0) return hsvToRgb(0, 1, 1);
  hues.sort((a, b) => a - b);
  // Largest gap on the circle.
  let bestGap = 0, bestMid = 0;
  for (let i = 0; i < hues.length; i++) {
    const cur = hues[i]!;
    const next = i + 1 < hues.length ? hues[i + 1]! : hues[0]! + 360;
    const gap = next - cur;
    if (gap > bestGap) {
      bestGap = gap;
      bestMid = ((cur + gap / 2) % 360 + 360) % 360;
    }
  }
  return hsvToRgb(bestMid, refS, refV);
}

/**
 * Grow or trim a stored color-variants array to `targetLen` visible slots.
 * - Slot 0 is always `null` (preset-natural).
 * - Existing entries from index 1 on are preserved verbatim, in order.
 * - Hidden entries are kept but take no slot, so the list is longer than
 *   `targetLen` by the hidden entries in front of the last visible one.
 * - Missing trailing slots are filled by repeatedly calling `nextAutoColor`.
 * - Entries behind the last needed visible slot are dropped when shrinking.
 */
export function growColorVariants(
  current: ColorEntry[] | undefined,
  targetLen: number,
  baseRGB: RGB | null,
): ColorEntry[] {
  if (targetLen <= 0) return [];
  const out: ColorEntry[] = [null]; // slot 0 always preset-natural
  let visible = 1;
  // Copy through user-set / previously generated entries until every slot is filled.
  if (current) {
    for (let i = 1; i < current.length && visible < targetLen; i++) {
      const entry = current[i] ?? null;
      out.push(entry);
      if (!entry?.hidden) visible++;
    }
  }
  while (visible < targetLen) {
    out.push(nextAutoColor(out, baseRGB));
    visible++;
  }
  return out;
}

/** The entries that take a slot (hidden ones left out), in slot order. */
export function visibleColorVariants(entries: ColorEntry[]): ColorEntry[] {
  return entries.filter(e => !e?.hidden);
}

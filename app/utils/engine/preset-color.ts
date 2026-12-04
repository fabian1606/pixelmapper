import type { Preset, PresetChannelSnapshot } from './preset-types';
import { resolveLayerPreset } from '~/utils/layers/resolve';
import { normalizeLayerContent } from '~/utils/layers/parts';

/** Neutral color when a preset carries no readable color at all. */
export const PRESET_FALLBACK_COLOR = '#475569';

/** RGB triple, channels 0–255. */
interface Rgb { r: number; g: number; b: number }

function toHexComponent(v: number): string {
  return Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
}

function toHex(c: Rgb): string {
  return `#${toHexComponent(c.r)}${toHexComponent(c.g)}${toHexComponent(c.b)}`;
}

/** Channel types that read as white light (mixed into all three channels). */
const WHITE_TYPES = new Set(['WHITE', 'WARM_WHITE', 'COOL_WHITE']);

/**
 * Color of one value set (channel type → 0–255). RGB channels give the
 * color; white channels lift all three (an RGBW wash at "white" is white,
 * a W-only fixture too). Null when no color channel is present.
 */
function rgbOfValues(values: ReadonlyArray<[type: string, value: number]>): Rgb | null {
  let r = 0, g = 0, b = 0, w = 0;
  let hasAny = false;
  for (const [type, v] of values) {
    if (type === 'RED') { r = Math.max(r, v); hasAny = true; }
    else if (type === 'GREEN') { g = Math.max(g, v); hasAny = true; }
    else if (type === 'BLUE') { b = Math.max(b, v); hasAny = true; }
    else if (WHITE_TYPES.has(type)) { w = Math.max(w, v); hasAny = true; }
  }
  if (!hasAny) return null;
  return { r: Math.max(r, w), g: Math.max(g, w), b: Math.max(b, w) };
}

/** Color of step 0 of channel snapshots (an ordinary preset row). */
function rgbOfChannels(channels: readonly PresetChannelSnapshot[]): Rgb | null {
  return rgbOfValues(channels.map(ch => [ch.channelType, ch.stepValues[0] ?? 0]));
}

/**
 * Color of a preset: ordinary rows read their RGB(W) channels, `source`
 * rows the layer they point to, layer presets (and layer variants, resolved
 * against `allPresets`) their `color` steps part. Effect rows carry no
 * static color and are skipped. `seen` guards against source cycles.
 */
function presetRgb(preset: Preset, allPresets: readonly Preset[], seen: Set<string>): Rgb | null {
  if (seen.has(preset.id)) return null;
  seen.add(preset.id);

  if (preset.layer) {
    const resolved = allPresets.length ? resolveLayerPreset(preset, allPresets) : preset;
    const content = normalizeLayerContent(resolved.content);
    if (content?.layer !== 'steps') return null;
    const part = content.parts.find(p => p.category === 'color');
    const step = part?.values.steps[0];
    return step ? rgbOfValues(Object.entries(step)) : null;
  }

  for (const cat of preset.categories ?? []) {
    if (cat.type !== 'color') continue;
    if (cat.channels?.length) {
      const rgb = rgbOfChannels(cat.channels);
      if (rgb) return rgb;
    }
    if (cat.source) {
      const src = allPresets.find(p => p.id === cat.source);
      if (!src) continue;
      if (src.color) {
        const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(src.color);
        if (m) return { r: parseInt(m[1]!, 16), g: parseInt(m[2]!, 16), b: parseInt(m[3]!, 16) };
      }
      const rgb = presetRgb(src, allPresets, seen);
      if (rgb) return rgb;
    }
  }
  return null;
}

/**
 * Preset color without the neutral fallback: the manual `preset.color`, else
 * the derived color, else null (no color information anywhere). Pass the
 * project's presets so layer variants and `source` rows can be followed.
 */
export function findPresetColor(preset: Preset, allPresets: readonly Preset[] = []): string | null {
  if (preset.color) return preset.color;
  const rgb = presetRgb(preset, allPresets, new Set());
  return rgb ? toHex(rgb) : null;
}

/**
 * Resolve a preset's display color. Manual `preset.color` wins; otherwise
 * it is derived from step 0 of the first color row (RGB/W channels), the
 * layer a `source` row references, or a layer preset's `color` part.
 * Falls back to a neutral gray when no color information is available.
 */
export function getPresetMainColor(preset: Preset, allPresets: readonly Preset[] = []): string {
  return findPresetColor(preset, allPresets) ?? PRESET_FALLBACK_COLOR;
}

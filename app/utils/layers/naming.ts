/**
 * Suggested names of new layers (preset-layers plan §4.2, UX rule O4).
 *
 * - Values: color names of the steps of the colour part where the values are recognisable as
 *   a color ("Red", "Red/Blue"; a step with a gradient is named by its
 *   stops), else the category ("Dimmer", "Beam", …).
 * - Motion / texture: the kind of the first element over all parts
 *   ("Travel", "Sparkle"; the texture kind `strobe` is named "Wave").
 * A number is appended on collision ("Red 2", "Red 3"); names compare
 * case-insensitively.
 */
import type { PresetCategoryType } from '~/utils/engine/preset-types';
import type { StopValues } from '~/utils/effects/types';
import type { LayerContent, LayerValuesPart } from './types';

// ── Labels ───────────────────────────────────────────────────────────────────

/** UI label of each category (the "else" name of a values layer). */
const CATEGORY_LABEL: Record<PresetCategoryType, string> = {
  color: 'Color',
  dimmer: 'Dimmer',
  movement: 'Position',
  beam: 'Beam',
  other: 'Other',
};

/** Most color names joined into one layer name. */
const MAX_COLOR_NAMES = 3;

/**
 * Element kinds whose name differs from their stored id: the texture kind
 * `strobe` is shown as "Wave" (texture package; the id stays for old data).
 */
const KIND_NAME: Record<string, string> = { strobe: 'Wave' };

/** Capitalized word ("travel" → "Travel"). */
function capitalize(s: string): string {
  return s.length === 0 ? s : s[0]!.toUpperCase() + s.slice(1);
}

// ── Colors ───────────────────────────────────────────────────────────────────

/**
 * Emitter colors (r, g, b weights) of the additive color channel types.
 * Wheels, presets and color temperature carry no recognisable color.
 */
const EMITTERS: Record<string, readonly [number, number, number]> = {
  RED: [1, 0, 0],
  GREEN: [0, 1, 0],
  BLUE: [0, 0, 1],
  WHITE: [1, 1, 1],
  WARM_WHITE: [1, 0.85, 0.6],
  COOL_WHITE: [0.85, 0.9, 1],
  AMBER: [1, 0.6, 0],
  LIME: [0.6, 1, 0],
  UV: [0.3, 0, 1],
  INDIGO: [0.3, 0, 1],
  CYAN: [0, 1, 1],
  MAGENTA: [1, 0, 1],
  YELLOW: [1, 1, 0],
};

/** Hue ranges (upper bound in degrees, exclusive) and their names. */
const HUES: readonly [number, string][] = [
  [15, 'Red'], [40, 'Orange'], [70, 'Yellow'], [160, 'Green'], [200, 'Cyan'],
  [250, 'Blue'], [285, 'Purple'], [330, 'Magenta'], [350, 'Pink'], [360, 'Red'],
];

/** Name of the color a set of channel values mixes, or null when no emitter type is present. */
export function colorName(values: StopValues): string | null {
  let r = 0;
  let g = 0;
  let b = 0;
  let any = false;
  for (const type in values) {
    const w = EMITTERS[type];
    if (!w) continue;
    any = true;
    const v = values[type]!;
    r += w[0] * v;
    g += w[1] * v;
    b += w[2] * v;
  }
  if (!any) return null;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max < 8) return 'Off';
  if ((max - min) / max < 0.25) return 'White';
  const d = max - min;
  let hue = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  hue = (hue * 60 + 360) % 360;
  for (const [upper, name] of HUES) if (hue < upper) return name;
  return 'Red';
}

/** Color names of a values part's steps, consecutive repeats merged; null when unrecognisable. */
function colorNames(part: LayerValuesPart): string | null {
  const content = part;
  const names: string[] = [];
  const push = (name: string | null) => {
    if (name && names[names.length - 1] !== name) names.push(name);
  };
  const gradients = content.values.gradients ?? [];
  for (let i = 0; i < content.values.steps.length; i++) {
    const g = gradients.find(x => x.stepIndex === i);
    if (g) for (const stop of g.stops) push(colorName(stop.values));
    else push(colorName(content.values.steps[i]!));
  }
  // A loop that ends on its first color names it once ("Red/Blue", not "Red/Blue/Red").
  if (names.length > 2 && names[names.length - 1] === names[0]) names.pop();
  if (names.length === 0) return null;
  return names.slice(0, MAX_COLOR_NAMES).join('/');
}

// ── Public API ───────────────────────────────────────────────────────────────

/** Base name of a layer from its content (no collision handling). */
function baseName(content: LayerContent): string {
  if (content.layer === 'steps') {
    // The colour part names the layer when there is one, else the first category.
    const color = content.parts.find(p => p.category === 'color');
    const first = content.parts[0];
    return (color ? colorNames(color) : null) ?? (first ? CATEGORY_LABEL[first.category] : 'Values');
  }
  // Elements of every part (motion segments / textures).
  const items: { kind: string; start: number; row: number }[] = [];
  for (const p of content.parts) {
    for (const it of content.layer === 'motion' ? p.effect.motion.items : p.effect.texture.items) items.push(it);
  }
  // First element: earliest start, the top row on a tie.
  let first: (typeof items)[number] | undefined;
  for (const it of items) {
    if (!first || it.start < first.start || (it.start === first.start && it.row < first.row)) first = it;
  }
  return first ? KIND_NAME[first.kind] ?? capitalize(first.kind) : capitalize(content.layer);
}

/** Suggested name of a new layer; " 2", " 3", … appended when the name is taken. */
export function suggestLayerName(content: LayerContent, taken: readonly string[]): string {
  const base = baseName(content);
  const used = new Set(taken.map(t => t.trim().toLowerCase()));
  if (!used.has(base.toLowerCase())) return base;
  for (let n = 2; ; n++) {
    const name = `${base} ${n}`;
    if (!used.has(name.toLowerCase())) return name;
  }
}

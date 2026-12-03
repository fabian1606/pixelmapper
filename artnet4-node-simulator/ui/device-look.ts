/**
 * Turns the DMX values of one device into what it would show: a colour per
 * pixel and, for moving heads, pan/tilt angles. Pure, so it can be tested.
 */
import type { ShutterRange, SlotRole } from '../ofl-modes';

/** RGB, 0..1 per channel. */
export type Rgb = [number, number, number];

/** What a device shows right now. */
export interface DeviceLook {
  pixels: Rgb[];
  /** Degrees from the centre of the range, null when the device has no pan/tilt. */
  pan: number | null;
  tilt: number | null;
}

/** Additive colour of each emitter at full level (rough, for display only). */
const EMITTERS: Record<string, Rgb> = {
  'red': [1, 0, 0],
  'green': [0, 1, 0],
  'blue': [0, 0, 1],
  'white': [1, 1, 1],
  'warm white': [1, 0.85, 0.6],
  'cold white': [0.85, 0.92, 1],
  'amber': [1, 0.75, 0],
  'lime': [0.75, 1, 0],
  'uv': [0.4, 0, 1],
  'indigo': [0.3, 0, 0.5],
  'cyan': [0, 1, 1],
};

/** CMY subtractive filters. */
const SUBTRACTIVE: Record<string, number> = { cyan: 0, magenta: 1, yellow: 2 };

/** Strobe period in ms (fixed: the renderer does not decode strobe speeds). */
const STROBE_PERIOD_MS = 120;

/** Value of a coarse(+fine) pair, 0..1. */
function level(coarse: number, fine: number | undefined): number {
  return fine === undefined ? coarse / 255 : ((coarse << 8) | fine) / 65535;
}

/** Shutter factor 0..1 of a shutter channel at a DMX value. */
function shutter(ranges: ShutterRange[], value: number, now: number): number {
  const range = ranges.find(r => value >= r.from && value <= r.to);
  if (!range || range.effect === 'open') return 1;
  if (range.effect === 'closed') return 0;
  return Math.floor(now / STROBE_PERIOD_MS) % 2 === 0 ? 1 : 0;
}

/**
 * Decodes the slots of a device starting at `dmx[start - 1]`.
 * `now` (ms) drives strobing.
 */
export function deviceLook(slots: SlotRole[], pixelCount: number, dmx: Uint8Array, start: number, now = Date.now()): DeviceLook {
  const value = (i: number) => dmx[start - 1 + i] ?? 0;

  // First pass: coarse/fine pairs per role key.
  const coarse = new Map<string, number>();
  const fine = new Map<string, number>();
  const shutters: Array<[ShutterRange[], number]> = [];
  const ranges = new Map<string, number>();
  slots.forEach((slot, i) => {
    if (slot.kind === 'shutter') {
      shutters.push([slot.ranges, value(i)]);
      return;
    }
    if (slot.kind === 'other') return;
    const key = slot.kind === 'color' ? `color:${slot.color}:${slot.pixel ?? '*'}` : slot.kind;
    if (slot.kind === 'pan' || slot.kind === 'tilt') ranges.set(slot.kind, slot.range);
    (slot.fine ? fine : coarse).set(key, value(i));
  });
  const get = (key: string) => (coarse.has(key) ? level(coarse.get(key)!, fine.get(key)) : null);

  const master = (get('dimmer') ?? 1) * shutters.reduce((f, [r, v]) => f * shutter(r, v, now), 1);
  const colorKeys = [...coarse.keys()].filter(k => k.startsWith('color:'));
  const hasAdditive = colorKeys.some(k => !(k.split(':')[1]! in SUBTRACTIVE));

  const pixels: Rgb[] = [];
  for (let p = 0; p < pixelCount; p++) {
    // Without additive emitters the source is white (CMY or dimmer-only fixtures).
    const rgb: number[] = hasAdditive ? [0, 0, 0] : [1, 1, 1];
    for (const key of colorKeys) {
      const [, color, pixel] = key.split(':') as [string, string, string];
      if (pixel !== '*' && Number(pixel) !== p) continue;
      const amount = get(key) ?? 0;
      const filter = SUBTRACTIVE[color];
      if (filter !== undefined) {
        rgb[filter] = (rgb[filter] ?? 0) * (1 - amount);
      } else {
        const e = EMITTERS[color] ?? [1, 1, 1];
        for (let c = 0; c < 3; c++) rgb[c] = (rgb[c] ?? 0) + e[c]! * amount;
      }
    }
    pixels.push(rgb.map(c => Math.min(1, c) * master) as Rgb);
  }

  const angle = (kind: 'pan' | 'tilt') => {
    const v = get(kind);
    return v === null ? null : (v - 0.5) * (ranges.get(kind) ?? 0);
  };
  return { pixels, pan: angle('pan'), tilt: angle('tilt') };
}

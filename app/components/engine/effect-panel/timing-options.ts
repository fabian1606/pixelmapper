/**
 * Option lists and parsing for the layer timing row (approved UX 1A, plan
 * D5/D11): beat lengths to pick from (any positive number can be typed),
 * beat offsets down to 1/16 beat, and the playback modes with their icons.
 */
import type { Component } from 'vue';
import { ArrowRightLeft, ArrowRightToLine, Repeat } from 'lucide-vue-next';
import type { Playback } from '~/utils/effects/types';

/** One pickable beat value. */
export interface BeatOption {
  label: string;
  value: number;
}

/** Lengths in beats offered by the length combobox. */
export const BEAT_OPTIONS: BeatOption[] = [
  { label: '1/16', value: 0.0625 },
  { label: '1/8', value: 0.125 },
  { label: '1/4', value: 0.25 },
  { label: '1/2', value: 0.5 },
  { label: '1', value: 1 },
  { label: '2', value: 2 },
  { label: '4', value: 4 },
  { label: '8', value: 8 },
  { label: '16', value: 16 },
  { label: '32', value: 32 },
];

/** Offsets in beats (1/16-beat resolution, plan D11). */
export const OFFSET_OPTIONS: BeatOption[] = [
  { label: '+0', value: 0 }, // "+0" like the other offsets (mockup 1A)
  ...BEAT_OPTIONS.filter(o => o.value <= 8).map(o => ({ label: `+${o.label}`, value: o.value })),
];

/** Playback modes in display order. */
export const PLAYBACK_OPTIONS: { value: Playback; label: string; icon: Component }[] = [
  { value: 'loop', label: 'Loop', icon: Repeat },
  { value: 'pingpong', label: 'Ping-pong', icon: ArrowRightLeft },
  { value: 'once-hold', label: 'Once & hold', icon: ArrowRightToLine },
];

/** Formats a beat value: the option label when one matches ("1/4"), else the number. */
export function formatBeats(value: number): string {
  const opt = BEAT_OPTIONS.find(o => Math.abs(o.value - value) < 1e-9);
  if (opt) return opt.label;
  return String(Math.round(value * 1000) / 1000);
}

/**
 * Parses a typed beat length: "3", "2.5", "1/4". Returns null for anything
 * that is not a positive finite number.
 */
export function parseBeats(text: string): number | null {
  const t = text.trim().replace(',', '.');
  const frac = /^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/.exec(t);
  const value = frac ? Number(frac[1]) / Number(frac[2]) : Number(t);
  return t !== '' && Number.isFinite(value) && value > 0 ? value : null;
}

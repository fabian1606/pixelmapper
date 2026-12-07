/**
 * Option lists and pure helpers of the Texture tab (approved UX X-A / A-A,
 * plan §4.6): the faders per texture kind, the wave rate dropdown (beats,
 * or Hz when the texture layer is in time mode), the anchor dropdown, and
 * whether "More" must open by itself. The stored kind id `strobe` is shown
 * as Wave (texture package 2026-12).
 */
import type { Component } from 'vue';
import { Crosshair, Globe, SquareDashed } from 'lucide-vue-next';
import { strobeRateDefault, TEXTURE_DEFAULT_PARAMS } from '~/utils/effects/defaults';
import { usesArrow } from '~/utils/effects/texture-features';
import type { Texture, TextureAnchor, TextureKind } from '~/utils/effects/types';
import type { SpeedConfig } from '~/utils/engine/types';

// ── Faders ───────────────────────────────────────────────────────────────────

/** One 0–1 fader of a texture param. */
export interface TextureFader {
  key: string;
  label: string;
}

/**
 * Faders per kind: `main` sits in the kind's first group (SPARKLE, WAVE)
 * or in SHAPE after STRENGTH (Noise, whose first group is the preset), `more`
 * under "More" next to the anchor. The wave's Amount (`scatter`) sits next
 * to its Offset (only for Random), the noise Drift is added by `moreFaders`.
 */
export const TEXTURE_FADERS: Record<TextureKind, { main: TextureFader[]; more: TextureFader[] }> = {
  noise: {
    main: [
      { key: 'frequency', label: 'Frequency' },
      { key: 'variation', label: 'Variation' },
      { key: 'hardness', label: 'Hardness' },
    ],
    more: [
      { key: 'coherence', label: 'Coherence' },
      { key: 'sync', label: 'Sync' },
    ],
  },
  sparkle: {
    main: [
      { key: 'density', label: 'Density' },
      { key: 'decay', label: 'Decay' },
    ],
    more: [],
  },
  strobe: {
    main: [{ key: 'flash', label: 'Flash' }],
    more: [],
  },
};

/** Drift fader of a noise (speed along the canvas arrow). */
const DRIFT_FADER: TextureFader = { key: 'drift', label: 'Drift' };

/**
 * Faders under "More" of a texture: the kind's list, plus Drift right after
 * Coherence when the noise has patches (the arrow does nothing without).
 */
export function moreFaders(texture: Texture): TextureFader[] {
  const list = TEXTURE_FADERS[texture.kind].more;
  if (texture.kind !== 'noise' || !usesArrow(texture)) return list;
  const at = list.findIndex(f => f.key === 'coherence') + 1;
  return [...list.slice(0, at), DRIFT_FADER, ...list.slice(at)];
}

/** Value of a param, falling back to the kind's default. */
export function paramValue(texture: Texture, key: string): number {
  return texture.params[key] ?? TEXTURE_DEFAULT_PARAMS[texture.kind][key] ?? 0;
}

// ── Wave rate ────────────────────────────────────────────────────────────────

/** One pickable strobe rate in the layer's unit. */
export interface RateOption {
  value: number;
  label: string;
}

/** Wave periods in beats (beat mode), like the timing lengths; 2 and 4 for slow soft waves. */
export const STROBE_BEAT_RATES: RateOption[] = [
  { value: 1 / 16, label: '1/16' },
  { value: 1 / 8, label: '1/8' },
  { value: 1 / 4, label: '1/4' },
  { value: 1 / 2, label: '1/2' },
  { value: 1, label: '1' },
  { value: 2, label: '2' },
  { value: 4, label: '4' },
];

/** Wave frequencies in Hz (time mode; 10 Hz is the default, 0.5 and 1 for slow soft waves). */
export const STROBE_HZ_RATES: RateOption[] = [0.5, 1, 2, 4, 8, 10, 12, 16].map(v => ({ value: v, label: String(v) }));

/** Rate options of a texture layer's unit. */
export function strobeRateOptions(mode: SpeedConfig['mode']): RateOption[] {
  return mode === 'time' ? STROBE_HZ_RATES : STROBE_BEAT_RATES;
}

/** Unit label next to the rate ("beat" / "Hz"). */
export function strobeRateUnit(mode: SpeedConfig['mode']): string {
  return mode === 'time' ? 'Hz' : 'beat';
}

/** Current rate of a strobe (absent = the unit's default). */
export function strobeRate(texture: Texture, mode: SpeedConfig['mode']): number {
  return texture.params.rate ?? strobeRateDefault(mode);
}

/** Label of a rate: the option's label, else the rounded number. */
export function strobeRateLabel(rate: number, mode: SpeedConfig['mode']): string {
  const opt = strobeRateOptions(mode).find(o => Math.abs(o.value - rate) < 1e-9);
  return opt ? opt.label : String(Math.round(rate * 1000) / 1000);
}

// ── Anchor ───────────────────────────────────────────────────────────────────

/** One anchor option. */
export interface AnchorOption {
  value: TextureAnchor;
  label: string;
  icon: Component;
}

/** All anchors in display order. */
export const ANCHORS: AnchorOption[] = [
  { value: 'progress', label: 'Everywhere', icon: Globe },
  { value: 'front', label: 'On the front', icon: Crosshair },
  { value: 'space', label: 'In an area', icon: SquareDashed },
];

/**
 * Anchors offered for a texture: "On the front" only when the motion layer
 * has segments (controls that do nothing are hidden), or when it is the
 * current value (so the dropdown can still show it).
 */
export function anchorOptions(hasMotion: boolean, current: TextureAnchor): AnchorOption[] {
  return ANCHORS.filter(a => a.value !== 'front' || hasMotion || current === 'front');
}

// ── "More" opens by itself ───────────────────────────────────────────────────

/**
 * True when a value under "More" differs from its default (approved UX
 * A-A): the anchor is not "Everywhere", or a rare param is set off its
 * default. "More" then opens by itself so the setting is never hidden.
 */
export function moreDiffers(texture: Texture): boolean {
  if (texture.anchor !== 'progress') return true;
  const defaults = TEXTURE_DEFAULT_PARAMS[texture.kind];
  return moreFaders(texture).some(f => Math.abs(paramValue(texture, f.key) - (defaults[f.key] ?? 0)) > 1e-6);
}

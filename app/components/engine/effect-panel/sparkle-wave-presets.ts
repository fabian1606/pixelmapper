/**
 * Sparkle and Wave presets of the Texture tab (texture package 2026-12,
 * looks of the approved sketch `effect-clusters.html`). Shape and matching
 * rules: `texture-presets.ts`.
 *
 * Sparkle: Twinkle (heads flash), Dropouts (whole fixtures drop out),
 * Glitch (cells drop out with a very short decay), Cell flashes (Voronoi
 * cells flash).
 * Wave: Strobe (hard, 1/4 beat — the default wave), Tremolo (soft, 2
 * beats), Beat pump (full on the beat, then decays), Checker (square cells
 * in antiphase), Scanlines (hard lines travelling down the rig).
 */
import type { TexturePreset } from './texture-presets';

/** Downwards on the canvas (screen y points down). */
const DOWN = Math.PI / 2;

export const SPARKLE_PRESETS: TexturePreset[] = [
  { id: 'twinkle', label: 'Twinkle', params: { density: 0.25, decay: 0.25 }, mode: 'flash' },
  { id: 'dropouts', label: 'Dropouts', params: { density: 0.3, decay: 0.15 }, mode: 'dropout', unit: 'fixture' },
  { id: 'glitch', label: 'Glitch', params: { density: 0.45, decay: 0.04 }, mode: 'dropout', unit: 'cells', cellShape: 'squares', cellShare: 0.2 },
  { id: 'cell-flashes', label: 'Cell flashes', params: { density: 0.4, decay: 0.35 }, mode: 'flash', unit: 'cells', cellShape: 'voronoi', cellShare: 0.2 },
];

export const WAVE_PRESETS: TexturePreset[] = [
  { id: 'strobe', label: 'Strobe', params: { flash: 0.3 }, shape: 'hard', offset: 'none', rateBeats: 0.25 },
  { id: 'tremolo', label: 'Tremolo', params: {}, shape: 'soft', offset: 'none', rateBeats: 2 },
  { id: 'beat-pump', label: 'Beat pump', params: {}, shape: 'pump', offset: 'none', rateBeats: 1 },
  { id: 'checker', label: 'Checker', params: { flash: 0.5 }, shape: 'hard', offset: 'alternate', unit: 'cells', cellShape: 'squares', rateBeats: 1 },
  { id: 'scanlines', label: 'Scanlines', params: { flash: 0.35 }, shape: 'hard', offset: 'direction', arrow: { angle: DOWN, share: 0.25 }, rateBeats: 1 },
];

/**
 * Option lists of the texture features in the Texture tab (texture package
 * 2026-12): Unit (every kind), Cell shape (unit Cells), Sparkle Mode, Wave
 * Shape and Offset, the preset dropdown entries, and which wave faders show.
 * Discrete choices only — everything spatial (arrow, cell grid placement)
 * is edited on the canvas.
 */
import { Boxes, CircleDot, Columns4, Grid2x2, Maximize } from 'lucide-vue-next';
import { waveOffsetOf, waveShapeOf } from '~/utils/effects/texture-features';
import type { SparkleMode, Texture, TextureCellShape, TextureKind, TextureUnit, WaveOffset, WaveShape } from '~/utils/effects/types';
import type { PanelSelectOption } from './PanelSelectRow.vue';
import { SHAPE_PICTOGRAMS } from './pattern-pictograms';
import { texturePresets } from './texture-presets';

/** A select option with a typed value. */
type TypedOption<T extends string> = PanelSelectOption & { value: T };

// ── Unit ─────────────────────────────────────────────────────────────────────

/** Units in display order (icons in the spirit of the pattern "Step by"). */
export const UNIT_OPTIONS: TypedOption<TextureUnit>[] = [
  { value: 'pixel', label: 'Pixel', icon: Columns4, description: 'Every head gets its own value' },
  { value: 'fixture', label: 'Fixture', icon: CircleDot, description: 'All heads of a fixture share a value' },
  { value: 'group', label: 'Group', icon: Boxes, description: 'Fixtures of one sidebar group share a value (a fixture in no group is its own unit)' },
  { value: 'all', label: 'All', icon: Maximize, description: 'The whole rig shares one value' },
  { value: 'cells', label: 'Cells', icon: Grid2x2, description: 'Heads in one cell of a grid on the canvas share a value' },
];

/** Cell shapes of the Cells unit (pictograms of the pattern shapes). */
export const CELL_SHAPE_OPTIONS: TypedOption<TextureCellShape>[] = [
  { value: 'squares', label: 'Squares', icon: SHAPE_PICTOGRAMS.checker },
  { value: 'voronoi', label: 'Voronoi', icon: SHAPE_PICTOGRAMS.voronoi },
  { value: 'hex', label: 'Hex', icon: SHAPE_PICTOGRAMS.hex },
];

// ── Sparkle ──────────────────────────────────────────────────────────────────

/** Sparkle modes. */
export const SPARKLE_MODE_OPTIONS: TypedOption<SparkleMode>[] = [
  { value: 'flash', label: 'Flash', description: 'Units flash up and fade out' },
  { value: 'dropout', label: 'Dropout', description: 'Units drop out and fade back in' },
];

// ── Wave ─────────────────────────────────────────────────────────────────────

/** Wave shapes. */
export const WAVE_SHAPE_OPTIONS: TypedOption<WaveShape>[] = [
  { value: 'hard', label: 'Hard', description: 'On / off; Flash sets how long it is on' },
  { value: 'soft', label: 'Soft', description: 'Smooth up and down' },
  { value: 'pump', label: 'Pump', description: 'Full on the beat, then decays' },
];

/** Wave offsets between units. */
export const WAVE_OFFSET_OPTIONS: TypedOption<WaveOffset>[] = [
  { value: 'none', label: 'None', description: 'All units together' },
  { value: 'random', label: 'Random', description: 'Every unit starts at a random point; Amount sets how far apart' },
  { value: 'alternate', label: 'Alternate', description: 'Neighbouring units in antiphase' },
  { value: 'direction', label: 'Direction', description: 'The wave travels along the arrow on the canvas' },
];

/** Scatter a Random offset starts with when the texture has none (0 would look like None). */
export const DEFAULT_RANDOM_AMOUNT = 0.5;

/** True when the Flash fader shows (it only shapes a Hard wave). */
export function showsWaveFlash(t: Texture): boolean {
  return t.kind === 'strobe' && waveShapeOf(t) === 'hard';
}

/** True when the Amount fader (`scatter`) shows (only for the Random offset). */
export function showsWaveAmount(t: Texture): boolean {
  return t.kind === 'strobe' && waveOffsetOf(t) === 'random';
}

// ── Presets ──────────────────────────────────────────────────────────────────

/** Preset dropdown entries of a kind (id + label). */
export function presetOptions(kind: TextureKind): { value: string; label: string }[] {
  return texturePresets(kind).map(p => ({ value: p.id, label: p.label }));
}

/** Label of a preset id, or "Custom" (null or unknown). */
export function presetLabel(kind: TextureKind, id: string | null): string {
  return texturePresets(kind).find(p => p.id === id)?.label ?? 'Custom';
}

/**
 * Labels and icons of element kinds (chips, kind dropdown, empty states)
 * and the small option lists of the Motion tab. Icons match the canvas
 * toolbar (canvas-tools/tool-defs.ts), so chip, glyph and tool read as one
 * thing.
 */
import type { Component } from 'vue';
import { Activity, Boxes, CircleDashed, CircleDot, Columns4, Grid2x2, Grid3x3, MoveRight, RotateCw, Shuffle, Sparkle, Waves, Zap } from 'lucide-vue-next';
import type { MotionKind, PatternFold, PatternOrder, PatternRepeat, PatternShape, PatternUnit, TextureKind } from '~/utils/effects/types';
import { FOLD_PICTOGRAMS, SHAPE_PICTOGRAMS } from './pattern-pictograms';

/** Motion kinds offered in the panel. */
export const MOTION_KINDS: { value: MotionKind; label: string; icon: Component }[] = [
  { value: 'travel', label: 'Travel', icon: MoveRight },
  { value: 'expand', label: 'Expand', icon: CircleDashed },
  { value: 'rotate', label: 'Rotate', icon: RotateCw },
  { value: 'pattern', label: 'Pattern', icon: Grid3x3 },
  { value: 'pulse', label: 'Pulse', icon: Activity },
];

/** Icon of a motion kind (fallback: Travel). */
export function motionKindIcon(kind: MotionKind): Component {
  return MOTION_KINDS.find(k => k.value === kind)?.icon ?? MoveRight;
}

/** Label of a motion kind. */
export function motionKindLabel(kind: MotionKind): string {
  return MOTION_KINDS.find(k => k.value === kind)?.label ?? 'Pattern';
}

/** Texture kind labels and icons. */
export const TEXTURE_KINDS: Record<TextureKind, { label: string; icon: Component }> = {
  noise: { label: 'Noise', icon: Waves },
  sparkle: { label: 'Sparkle', icon: Sparkle },
  // Stored kind id `strobe`, shown as Wave (texture package); Strobe is its Hard preset.
  strobe: { label: 'Wave', icon: Zap },
};

/** One "Step by" choice: a unit with its repeat (approved UX U-A). */
export interface PatternStepOption {
  value: string;
  label: string;
  icon: Component;
  unit: PatternUnit;
  repeat: PatternRepeat;
}

/** "Step by" options of the ORDER group, each repeat right below its unit. */
export const PATTERN_STEPS: PatternStepOption[] = [
  { value: 'group', label: 'Groups', icon: Boxes, unit: 'group', repeat: 'rig' },
  { value: 'fixture', label: 'Fixtures', icon: CircleDot, unit: 'fixture', repeat: 'rig' },
  { value: 'fixture-each', label: 'Fixtures · each group', icon: CircleDot, unit: 'fixture', repeat: 'container' },
  { value: 'head', label: 'Heads', icon: Columns4, unit: 'head', repeat: 'rig' },
  { value: 'head-each', label: 'Heads · each fixture', icon: Columns4, unit: 'head', repeat: 'container' },
  { value: 'space', label: 'Space', icon: Grid2x2, unit: 'space', repeat: 'rig' },
];

/** "Step by" value of a unit and repeat. */
export function patternStepValue(unit: PatternUnit, repeat: PatternRepeat | undefined): string {
  const each = repeat === 'container' && (unit === 'fixture' || unit === 'head');
  return each ? `${unit}-each` : unit;
}

/** Fold of a pattern (approved UX F-A, + Random): pictogram + label. */
export const PATTERN_FOLDS: { value: PatternFold; label: string; icon: Component }[] = [
  { value: 1, label: 'One by one', icon: FOLD_PICTOGRAMS[1]! },
  { value: 2, label: 'Every 2nd', icon: FOLD_PICTOGRAMS[2]! },
  { value: 3, label: 'Every 3rd', icon: FOLD_PICTOGRAMS[3]! },
  { value: 4, label: 'Every 4th', icon: FOLD_PICTOGRAMS[4]! },
  { value: 'pairs', label: 'Pairs', icon: FOLD_PICTOGRAMS.pairs! },
  { value: 'halves', label: 'Halves', icon: FOLD_PICTOGRAMS.halves! },
  { value: 'random', label: 'Random', icon: Shuffle },
];

/** Cell shapes of the space unit (approved UX SH-A). */
export const PATTERN_SHAPE_OPTIONS: { value: PatternShape; label: string; icon: Component }[] = [
  { value: 'stripes', label: 'Stripes', icon: SHAPE_PICTOGRAMS.stripes },
  { value: 'checker', label: 'Checker', icon: SHAPE_PICTOGRAMS.checker },
  { value: 'rings', label: 'Rings', icon: SHAPE_PICTOGRAMS.rings },
  { value: 'diamonds', label: 'Diamonds', icon: SHAPE_PICTOGRAMS.diamonds },
  { value: 'sectors', label: 'Sectors', icon: SHAPE_PICTOGRAMS.sectors },
  { value: 'voronoi', label: 'Voronoi', icon: SHAPE_PICTOGRAMS.voronoi },
  { value: 'hex', label: 'Hex', icon: SHAPE_PICTOGRAMS.hex },
];

/** Order source of a pattern (under "More"; Random is a fold). */
export const PATTERN_ORDERS: { value: PatternOrder; label: string }[] = [
  { value: 'drawn', label: 'Drawn' },
  { value: 'patch', label: 'Patch order' },
];

/**
 * Fill of the panel's faders (Strength, noise Shape): neutral, as in the
 * approved mockups (2B/3B), not the primary yellow of live faders — the
 * label stays readable and yellow keeps meaning "selected".
 */
export const PANEL_FADER_FILL = 'rgba(255, 255, 255, 0.11)';

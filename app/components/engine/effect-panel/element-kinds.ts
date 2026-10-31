/**
 * Labels and icons of element kinds (chips, kind dropdown, empty states)
 * and the small option lists of the Motion tab. Icons match the canvas
 * toolbar (canvas-tools/tool-defs.ts), so chip, glyph and tool read as one
 * thing.
 */
import type { Component } from 'vue';
import { CircleDashed, Grid3x3, MoveRight, RotateCw, Sparkle, Waves, Zap } from 'lucide-vue-next';
import type { Easing, MotionKind, PatternEvery, PatternOrder, TextureKind } from '~/utils/effects/types';

/** Motion kinds offered in the panel. */
export const MOTION_KINDS: { value: MotionKind; label: string; icon: Component }[] = [
  { value: 'travel', label: 'Travel', icon: MoveRight },
  { value: 'expand', label: 'Expand', icon: CircleDashed },
  { value: 'rotate', label: 'Rotate', icon: RotateCw },
  { value: 'pattern', label: 'Pattern', icon: Grid3x3 },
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
  strobe: { label: 'Strobe', icon: Zap },
};

/** Fold of a pattern (ORDER group, approved UX PT-A). */
export const PATTERN_EVERY: { value: PatternEvery; label: string }[] = [
  { value: 1, label: 'One by one' },
  { value: 2, label: 'Every 2nd' },
  { value: 3, label: 'Every 3rd' },
  { value: 4, label: 'Every 4th' },
];

/** Order source of a pattern (under "More"; choosing Random again reshuffles). */
export const PATTERN_ORDERS: { value: PatternOrder; label: string }[] = [
  { value: 'drawn', label: 'Drawn' },
  { value: 'patch', label: 'Patch order' },
  { value: 'groups', label: 'Groups' },
  { value: 'random', label: 'Random' },
];

/** Easing options under "More". */
export const EASINGS: { value: Easing; label: string }[] = [
  { value: 'linear', label: 'Linear' },
  { value: 'ease-in', label: 'Ease in' },
  { value: 'ease-out', label: 'Ease out' },
  { value: 'ease-in-out', label: 'Ease in-out' },
];

/**
 * Fill of the panel's faders (Strength, noise Shape): neutral, as in the
 * approved mockups (2B/3B), not the primary yellow of live faders — the
 * label stays readable and yellow keeps meaning "selected".
 */
export const PANEL_FADER_FILL = 'rgba(255, 255, 255, 0.11)';

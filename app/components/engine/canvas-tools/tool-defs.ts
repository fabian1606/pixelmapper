/**
 * Tools of the canvas toolbar per editor tab (approved toolbar 4A, plan
 * §4.5; Phase 5 TB-A, §4.6): icons only, Select first, then the tab's tools.
 * - Steps: Select | Gradient (Fill dropped, F-A).
 * - Motion: Select | Arrow · Point · Rotate · Pattern · Pulse (one-shot:
 *   adds a pulse over the whole section and selects it).
 * - Texture: Select | Noise · Sparkle · Wave (stored kind `strobe`; one-shot: they add over the
 *   whole section and select the new texture).
 */
import { h } from 'vue';
import type { Component, FunctionalComponent } from 'vue';
import type { EffectLayer, TextureKind } from '~/utils/effects/types';
import type { LayerTools } from '~/utils/effects/editor-state';
import { Activity, CircleDashed, Grid3x3, MousePointer2, MoveRight, RotateCw, Sparkle, Waves, Zap } from 'lucide-vue-next';

/**
 * Gradient tool icon of the approved mockup (two end dots and a dashed line;
 * lucide has no match). Same 24-grid stroke style as the lucide icons.
 */
const GradientIcon: FunctionalComponent = (_props, { attrs }) =>
  h('svg', {
    ...attrs,
    'xmlns': 'http://www.w3.org/2000/svg',
    'viewBox': '0 0 24 24',
    'fill': 'none',
    'stroke': 'currentColor',
    'stroke-width': 2,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
  }, [
    h('circle', { cx: 5, cy: 19, r: 2 }),
    h('circle', { cx: 19, cy: 5, r: 2 }),
    h('path', { 'd': 'M6.5 17.5l11-11', 'stroke-dasharray': '2 2.5' }),
  ]);

/** One toolbar button. */
export interface ToolDef<L extends EffectLayer = EffectLayer> {
  id: LayerTools[L];
  /** Short name (aria label). */
  label: string;
  /** Tooltip: tool name and gesture ("Arrow · drag to add Travel"). */
  tooltip: string;
  icon: Component;
  /**
   * One-shot tools add their element on click instead of arming a canvas
   * gesture (Texture has no "where", design "Texture hat kein Wo").
   */
  oneShot?: boolean;
}

/** Texture kind each one-shot Texture tool adds. */
export const TEXTURE_TOOL_KIND: Record<Exclude<LayerTools['texture'], 'select'>, TextureKind> = {
  noise: 'noise',
  sparkle: 'sparkle',
  strobe: 'strobe',
};

/** Select tool shared by every tab (kept in Texture for a uniform toolbar). */
const SELECT = { id: 'select', label: 'Select', tooltip: 'Select', icon: MousePointer2 } as const;

/** Toolbar content per tab, in display order (Select is followed by a separator). */
export const TAB_TOOLS: { [L in EffectLayer]: ToolDef<L>[] } = {
  steps: [
    SELECT,
    { id: 'gradient', label: 'Gradient', tooltip: 'Gradient · drag to blend this step', icon: GradientIcon },
  ],
  motion: [
    SELECT,
    { id: 'arrow', label: 'Arrow', tooltip: 'Arrow · drag to add Travel', icon: MoveRight },
    { id: 'point', label: 'Point', tooltip: 'Point · click to add Expand · Alt-click adds an origin to the selected Expand, Alt-click an origin to remove it', icon: CircleDashed },
    { id: 'rotate', label: 'Rotate', tooltip: 'Rotate · click the center to add Rotate', icon: RotateCw },
    { id: 'pattern', label: 'Pattern', tooltip: 'Pattern · drag a line to set the order', icon: Grid3x3 },
    { id: 'pulse', label: 'Pulse', tooltip: 'Pulse · click to add Pulse (everything at once)', icon: Activity, oneShot: true },
  ],
  texture: [
    SELECT,
    { id: 'noise', label: 'Noise', tooltip: 'Noise · click to add Noise', icon: Waves, oneShot: true },
    { id: 'sparkle', label: 'Sparkle', tooltip: 'Sparkle · click to add Sparkle', icon: Sparkle, oneShot: true },
    { id: 'strobe', label: 'Wave', tooltip: 'Wave · click to add Wave', icon: Zap, oneShot: true },
  ],
};

/**
 * Fixed toolbar width in px (4A / TB-A: the width never jumps between tabs,
 * content centered): the widest tab (Motion: 6 buttons + separator) in the
 * alignment toolbar's metrics — 28 px buttons, 4 px gaps, 4 px padding,
 * 9 px separator, border = 211 px.
 */
export const TOOLBAR_WIDTH_PX = 6 * 28 + 6 * 4 + 9 + 2 * 4 + 2;

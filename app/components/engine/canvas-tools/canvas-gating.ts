/**
 * Canvas gating of the effect editor (design rules 5, 6, 13; plan §4.3),
 * pure part: who owns the pointer on the 2D canvas and which toolbar shows.
 *
 * - No effect shown in the panel → the canvas behaves as before (fixtures,
 *   alignment toolbar).
 * - Steps tab → fixtures stay selectable (rule 13), the toolbar holds the
 *   Steps tools.
 * - Motion / Texture tab → fixtures get neither hover nor drags; clicks go
 *   to the effect elements. With the Select tool a click on another fixture
 *   moves the selection (the panel stays open on it) and an empty click
 *   clears it (the panel closes) — see `fixture-click.ts`.
 */
import type { EditorState } from '~/utils/effects/editor-state';
import { isFixtureSelectable } from '~/utils/effects/editor-state';

/** Who receives pointer input on the canvas. */
export type CanvasPointerOwner = 'fixtures' | 'effect';

/** Which toolbar the canvas shows. */
export type CanvasToolbarMode = 'alignment' | 'effect';

/** The slice of the editor state the gating reads. */
export type GatingState = Pick<EditorState, 'effectId' | 'activeTab'>;

/** Whether the panel currently shows an effect (a category). */
export function isEffectShown(state: GatingState): boolean {
  return state.effectId !== null;
}

/**
 * Rule 13: fixtures only take pointer input when no effect is shown or the
 * Steps tab is active; otherwise the effect overlay owns the pointer.
 */
export function canvasPointerOwner(state: GatingState): CanvasPointerOwner {
  if (!isEffectShown(state)) return 'fixtures';
  return isFixtureSelectable(state as EditorState) ? 'fixtures' : 'effect';
}

/**
 * Plan §4.3: tab tools while the panel shows a category, alignment tools
 * otherwise. View faces (Phase 5.5): in a face other than the focused
 * effect's (`faceMatches` false) its overlays hide and the fixtures keep
 * the pointer, so the effect tools hide as well.
 */
export function canvasToolbarMode(state: GatingState, faceMatches = true): CanvasToolbarMode {
  return isEffectShown(state) && faceMatches ? 'effect' : 'alignment';
}

/** Rule 5: motion glyphs show (and are clickable) only in the Motion tab of a shown effect. */
export function showsMotionGlyphs(state: GatingState): boolean {
  return isEffectShown(state) && state.activeTab === 'motion';
}

/**
 * Whether the effect overlay takes every press on the canvas: whenever it
 * owns the pointer (Motion / Texture), and in the Steps tab while the
 * Gradient tool is armed — the drag draws the gradient line and must not
 * change the fixture selection.
 */
export function overlayCapturesPointer(state: GatingState & Pick<EditorState, 'tool'>): boolean {
  if (canvasPointerOwner(state) === 'effect') return true;
  return isEffectShown(state) && state.activeTab === 'steps' && state.tool.steps === 'gradient';
}

/** The step gradient overlay shows in the Steps tab of a shown effect (only while the step is a gradient). */
export function showsGradientOverlay(state: GatingState): boolean {
  return isEffectShown(state) && state.activeTab === 'steps';
}

/** Texture areas show (and are clickable) only in the Texture tab of a shown effect. */
export function showsTextureAreas(state: GatingState): boolean {
  return isEffectShown(state) && state.activeTab === 'texture';
}

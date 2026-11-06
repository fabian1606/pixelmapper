/**
 * Faces that effects and modifier instances are bound to (view faces plan,
 * Phases 2 and 5).
 *
 * `needsViewSwitch` must see every bound face of the project, not only the
 * focused effect: an effect bound to `front` has to stay editable even after
 * its fixtures were turned flat again. Preset effect rows count too, since
 * recalling the preset brings the effect back.
 */
import type { Effect } from '~/utils/effects/types';
import type { ModifierInstance } from '~/utils/engine/types';
import type { Preset } from '~/utils/engine/preset-types';
import { viewFaceOrDefault, type ViewFace } from './view-faces';

/** Something that may carry a view face (effect, modifier instance). */
type ViewBound = { view?: ViewFace } | null | undefined;

/**
 * Every face stored on the live effects, the modifier instances and the
 * effect rows of saved presets (`undefined` = top, as stored).
 */
export function* collectBoundViews(
  effects: readonly Effect[],
  modifiers: readonly ModifierInstance[] = [],
  presets: readonly Preset[] = [],
): Generator<ViewFace | undefined> {
  for (const e of effects) yield e.view;
  for (const m of modifiers) yield m.view;
  for (const p of presets) {
    for (const c of p.categories) {
      if (c.effect) yield c.effect.view;
    }
  }
}

/** Face an effect or modifier instance computes in (missing = top). */
export function boundFace(item: ViewBound): ViewFace {
  return viewFaceOrDefault(item?.view);
}

/**
 * Whether the canvas overlays of an effect / modifier may show in a face:
 * handles and glyphs only make sense in the face the item computes in.
 * Nothing focused (null) always matches, so creation tools stay available.
 */
export function isShownInFace(item: ViewBound, face: ViewFace): boolean {
  return !item || boundFace(item) === face;
}

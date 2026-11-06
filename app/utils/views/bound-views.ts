/**
 * Faces that effect elements and modifier instances are bound to (view
 * faces plan, Phases 2 and 5; "Ansicht pro Element").
 *
 * The face lives on each element of an effect — motion segment, texture,
 * step gradient (`view`, missing = top) — and on modifier instances.
 * `needsViewSwitch` must see every bound face of the project, not only the
 * focused element: a segment bound to `front` has to stay editable even
 * after its fixtures were turned flat again. Preset effect rows count too,
 * since recalling the preset brings the effect back.
 */
import type { Effect } from '~/utils/effects/types';
import type { ModifierInstance } from '~/utils/engine/types';
import type { Preset } from '~/utils/engine/preset-types';
import { DEFAULT_VIEW_FACE, viewFaceOrDefault, type ViewFace } from './view-faces';

/** Something that may carry a view face (element, modifier instance). */
export type ViewBound = { view?: ViewFace } | null | undefined;

/** Every face stored on the elements of one effect (`undefined` = top, as stored). */
export function* effectElementViews(effect: Effect): Generator<ViewFace | undefined> {
  for (const s of effect.motion.items) yield s.view;
  for (const t of effect.texture.items) yield t.view;
  for (const g of effect.gradients ?? []) yield g.view;
}

/**
 * Every face stored on the elements of the live effects, the modifier
 * instances and the elements of saved preset effect rows.
 */
export function* collectBoundViews(
  effects: readonly Effect[],
  modifiers: readonly ModifierInstance[] = [],
  presets: readonly Preset[] = [],
): Generator<ViewFace | undefined> {
  for (const e of effects) yield* effectElementViews(e);
  for (const m of modifiers) yield m.view;
  for (const p of presets) {
    for (const c of p.categories) {
      if (c.effect) yield* effectElementViews(c.effect);
    }
  }
}

/** Face an element or modifier instance computes in (missing = top). */
export function boundFace(item: ViewBound): ViewFace {
  return viewFaceOrDefault(item?.view);
}

/**
 * Whether an element's canvas glyphs and handles show in a face: they only
 * make sense in the face the element computes in; elements of other faces
 * are not drawn.
 */
export function isShownInFace(item: ViewBound, face: ViewFace): boolean {
  return boundFace(item) === face;
}

/**
 * `item` bound to `face`: `view` is stored only for faces other than top
 * (missing = top), so top elements keep their old shape.
 */
export function withFace<T extends { view?: ViewFace }>(item: T, face: ViewFace | undefined): T {
  const { view: _old, ...rest } = item;
  const f = viewFaceOrDefault(face);
  return (f === DEFAULT_VIEW_FACE ? rest : { ...rest, view: f }) as T;
}

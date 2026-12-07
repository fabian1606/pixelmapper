/**
 * Canvas handles of the selected texture (Texture tab), render model and
 * drag start: the arrow (`usesArrow`) and the cells grid (`usesCells`) of
 * the selected texture when it is bound to the current view face. The
 * overlay runs the drags (`textureGizmoPatch`, one undo step on release).
 */
import { computed, type ComputedRef } from 'vue';
import { defaultCells, effectiveArrow, usesArrow, usesCells } from '~/utils/effects/texture-features';
import type { Texture, Vec2 } from '~/utils/effects/types';
import type { ScreenPoint } from './glyph-geometry';
import type { SpaceGridView } from './pattern-canvas';
import {
  arrowTitle,
  cellsGridView,
  textureArrowView,
  type TextureArrowView,
  type TextureGizmoDrag,
  type TextureGizmoRole,
} from './texture-gizmos';

/** Inputs of the texture handles (all read lazily, so pans and previews follow). */
export interface TextureGizmoOptions {
  /** Texture tab shown (`showsTextureAreas`). */
  visible: () => boolean;
  /** Textures as drawn (the dragged one swapped for its preview). */
  textures: () => Texture[];
  /** Id of the selected texture, if any. */
  selectedId: () => string | null;
  /** Whether a texture is bound to the current face. */
  inFace: (t: Texture) => boolean;
  /** Effect fixture positions in the current face (default arrow / grid). */
  points: () => Vec2[];
  /** Normalized world → viewport px. */
  project: (p: Vec2) => ScreenPoint;
  pxPerUnit: () => number;
  viewport: () => { width: number; height: number };
  /** Reads the camera so the views follow pans and zooms. */
  trackCamera: () => void;
}

/** Render model of the selected texture's handles and its drag start. */
export function useTextureGizmos(o: TextureGizmoOptions): {
  arrow: ComputedRef<TextureArrowView | null>;
  grid: ComputedRef<SpaceGridView | null>;
  dragStart: (role: TextureGizmoRole, grab: Vec2) => TextureGizmoDrag | null;
} {
  /** The selected texture when the Texture tab shows it in the current face. */
  const selected = computed<Texture | null>(() => {
    const id = o.selectedId();
    if (!o.visible() || id === null) return null;
    const t = o.textures().find(x => x.id === id);
    return t && o.inFace(t) ? t : null;
  });

  /** Arrow of the selected texture (stored or default), when it does something. */
  const arrow = computed<TextureArrowView | null>(() => {
    o.trackCamera();
    const t = selected.value;
    if (!t || !usesArrow(t)) return null;
    return textureArrowView(effectiveArrow(t, o.points()), o.project, arrowTitle(t));
  });

  /** Faint cells grid of the selected texture (stored or default), unit `cells` only. */
  const grid = computed<SpaceGridView | null>(() => {
    o.trackCamera();
    const t = selected.value;
    if (!t || !usesCells(t)) return null;
    return cellsGridView(t.cells ?? defaultCells(o.points()), o.project, o.pxPerUnit(), o.viewport());
  });

  /**
   * Drag of a handle of the selected texture: the arrow or grid as drawn at
   * the press (the default one too, so the drag stores it). Null when the
   * handle is not shown.
   */
  function dragStart(role: TextureGizmoRole, grab: Vec2): TextureGizmoDrag | null {
    const t = selected.value;
    if (!t) return null;
    if (role === 'arrowMove' || role === 'arrowTip') {
      if (!usesArrow(t)) return null;
      return { type: 'texture-gizmo', id: t.id, role, grab, startArrow: effectiveArrow(t, o.points()) };
    }
    if (!usesCells(t)) return null;
    return { type: 'texture-gizmo', id: t.id, role, grab, startCells: t.cells ?? defaultCells(o.points()) };
  }

  return { arrow, grid, dragStart };
}

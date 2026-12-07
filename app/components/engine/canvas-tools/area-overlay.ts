/**
 * Texture area on the canvas (approved UX AR-A, plan §4.6), pure part: the
 * rectangle of a texture anchored "In an area" (`anchor: 'space'`) with a
 * round center handle (move) and a square corner handle (size, symmetric
 * around the center). Positions are normalized world space.
 */
import { createTextureArea } from '~/utils/effects/defaults';
import type { Texture, TextureArea, Vec2 } from '~/utils/effects/types';
import type { ScreenPoint } from './glyph-geometry';
import { clampToWorld, type WorldBounds } from './motion-gestures';
import type { ViewFace } from '~/utils/views/view-faces';

/** Smallest area side (normalized world units). */
export const MIN_AREA_SIZE = 0.02;

/** Which area handle is dragged. */
export type AreaRole = 'center' | 'corner';

/** Area of a texture (the default area when the anchor is set but no area stored yet). */
export function textureArea(t: Texture): TextureArea {
  return t.area ?? createTextureArea();
}

/** Rectangle in px with its handles. */
export interface AreaView {
  x: number;
  y: number;
  w: number;
  h: number;
  center: ScreenPoint;
  /** Bottom-right corner (size handle). */
  corner: ScreenPoint;
}

/** Screen rectangle of an area. */
export function areaView(area: TextureArea, project: (p: Vec2) => ScreenPoint): AreaView {
  const a = project({ x: area.center.x - area.size.x / 2, y: area.center.y - area.size.y / 2 });
  const b = project({ x: area.center.x + area.size.x / 2, y: area.center.y + area.size.y / 2 });
  return { x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y, center: project(area.center), corner: b };
}

/** New area for a handle drag with the pointer at `p`. */
export function areaDragPatch(area: TextureArea, role: AreaRole, p: Vec2, face: ViewFace = 'top', bounds?: WorldBounds): TextureArea {
  if (role === 'center') return { center: clampToWorld(p, face, bounds), size: { ...area.size } };
  return {
    center: { ...area.center },
    size: {
      x: Math.max(MIN_AREA_SIZE, 2 * Math.abs(p.x - area.center.x)),
      y: Math.max(MIN_AREA_SIZE, 2 * Math.abs(p.y - area.center.y)),
    },
  };
}

/** Undo label of an area drag. */
export function areaDragLabel(role: AreaRole): string {
  return role === 'center' ? 'Move Texture Area' : 'Resize Texture Area';
}

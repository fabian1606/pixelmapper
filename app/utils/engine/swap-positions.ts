import type { Fixture } from '~/utils/engine/core/fixture';
import type { SceneNode } from '~/utils/engine/core/group';
import { isCoveredBySelection } from '~/utils/engine/scene-tree';
import { kindWorldAabb } from '~/utils/kinds/kind-host';
import { FIXTURE_RADIUS } from '~/utils/engine/constants';
import { fixtureOrigin3 } from '~/utils/geometry/fixture-world-3d';
import { canvasTransform, localProjector } from '~/utils/views/canvas-projection';
import { project, unprojectDelta, type ViewFace } from '~/utils/views/view-faces';

// ── Figma-style position swap ────────────────────────────────────────────────
// Pure helpers behind the swap handles of a multi-selection: every selected
// fixture shows a dot at its visual center. Dragging a dot drags the fixture;
// hovering another fixture's original place moves that one into the dragged
// fixture's original place and shows a ghost where the dragged one will land.
//
// View faces: the canvas shows the projection of the current face, so every
// on-canvas position (centers, footprints) is face-aware. `top` keeps the
// classic 2D math exactly. The swap itself still writes stored world
// positions: the canvas center delta is unprojected onto the face's plane,
// the depth axis stays untouched (like the height in `top`).

/** Point in world pixels. */
export interface WorldPoint {
  x: number;
  y: number;
}

/** Minimum half extent (world px) of a footprint, like the canvas outline of kinds. */
const MIN_HALF_EXTENT = 8;

/** World-pixel AABB of a kind fixture's compiled bounds as `face` shows them. */
function faceKindAabb(f: Fixture, face: ViewFace): { minX: number; minY: number; maxX: number; maxY: number } | null {
  // Top keeps the classic 2D kind transform (bit-identical to before view faces).
  if (face === 'top') return kindWorldAabb(f);
  const b = f.kind?.compiled?.bounds;
  if (!b) return null;
  const proj = localProjector(f, face);
  const corners = [
    { x: b.x, y: b.y }, { x: b.x + b.w, y: b.y },
    { x: b.x, y: b.y + b.h }, { x: b.x + b.w, y: b.y + b.h },
  ].map(proj);
  return {
    minX: Math.min(...corners.map(p => p.x)),
    minY: Math.min(...corners.map(p => p.y)),
    maxX: Math.max(...corners.map(p => p.x)),
    maxY: Math.max(...corners.map(p => p.y)),
  };
}

/**
 * Visual center of a fixture in canvas world pixels of `face` (default:
 * top). Regular fixtures are drawn centered on their (projected) origin;
 * kind fixtures (curves, shapes) are placed by their origin, so their
 * visual center is the AABB center of the (projected) geometry.
 */
export function fixtureCenterWorld(f: Fixture, worldWidth: number, worldHeight: number, face: ViewFace = 'top'): WorldPoint {
  const box = f.kind ? faceKindAabb(f, face) : null;
  if (box) return { x: (box.minX + box.maxX) / 2, y: (box.minY + box.maxY) / 2 };
  if (face === 'top') return { x: f.fixturePosition.x * worldWidth, y: f.fixturePosition.y * worldHeight };
  const p = project(face, fixtureOrigin3(f));
  return { x: p.u * worldWidth, y: p.v * worldHeight };
}

/** A fixture's resting placement: normalized origin + visual center in world px. */
export interface SwapAnchor {
  /** Normalized `fixturePosition` (0–1). */
  pos: WorldPoint;
  /** Normalized height (`positionZ`); only read by faces that show the height. */
  z?: number;
  /** Visual center in world pixels. */
  center: WorldPoint;
}

/** A swapped placement: normalized x/y, plus the height when the face shows it. */
export interface SwapPlacement extends WorldPoint {
  z?: number;
}

/**
 * Positions that swap the visual centers of `a` and `b` in `face` (default:
 * top). Each fixture is shifted by the center delta (not assigned the
 * other's origin) so kind fixtures whose origin ≠ center land exactly where
 * the other one was drawn. For regular fixtures this is a plain position
 * swap. In `top` only x/y change — height (z) and rotation are left
 * untouched. Other faces unproject the canvas delta onto the face's plane:
 * the depth axis stays, the height (z) is part of the result in the side
 * faces (never below the floor).
 */
export function swapByCenters(
  a: SwapAnchor,
  b: SwapAnchor,
  worldWidth: number,
  worldHeight: number,
  face: ViewFace = 'top',
): { a: SwapPlacement; b: SwapPlacement } {
  const du = (b.center.x - a.center.x) / worldWidth;
  const dv = (b.center.y - a.center.y) / worldHeight;
  if (face === 'top') {
    return {
      a: { x: a.pos.x + du, y: a.pos.y + dv },
      b: { x: b.pos.x - du, y: b.pos.y - dv },
    };
  }
  const d = unprojectDelta(face, du, dv);
  const ra: SwapPlacement = { x: a.pos.x + d.x, y: a.pos.y + d.y };
  const rb: SwapPlacement = { x: b.pos.x - d.x, y: b.pos.y - d.y };
  // Bottom looks along the height axis, like top: the height stays.
  if (face !== 'bottom') {
    ra.z = Math.max(0, (a.z ?? 0) + d.z);
    rb.z = Math.max(0, (b.z ?? 0) - d.z);
  }
  return { a: ra, b: rb };
}

/** Outline of a fixture in world px — what the ghost preview draws. */
export interface FixtureFootprint {
  /** Half extents in world pixels. */
  halfW: number;
  halfH: number;
  /** Rotation in degrees around the visual center. */
  rotation: number;
}

/**
 * Footprint matching the canvas selection outline: regular fixtures are a
 * rotated box of `fixtureSize × FIXTURE_RADIUS`; kind fixtures use their
 * axis-aligned geometry bounds (min 8px half extent, like the canvas).
 * Outside `top`, regular fixtures use the axis-aligned bounds of their
 * projected box (a side view may flatten it to a line, hence the minimum).
 */
export function fixtureFootprint(f: Fixture, face: ViewFace = 'top'): FixtureFootprint {
  const box = f.kind ? faceKindAabb(f, face) : null;
  if (box) {
    return {
      halfW: Math.max((box.maxX - box.minX) / 2, MIN_HALF_EXTENT),
      halfH: Math.max((box.maxY - box.minY) / 2, MIN_HALF_EXTENT),
      rotation: 0,
    };
  }
  if (face !== 'top') {
    // Projected local axes (world px per local px) span the box's AABB.
    const [a, b, c, d] = canvasTransform(f, face);
    const hx = (f.fixtureSize?.x ?? 1) * FIXTURE_RADIUS;
    const hy = (f.fixtureSize?.y ?? 1) * FIXTURE_RADIUS;
    return {
      halfW: Math.max(Math.abs(a) * hx + Math.abs(c) * hy, MIN_HALF_EXTENT),
      halfH: Math.max(Math.abs(b) * hx + Math.abs(d) * hy, MIN_HALF_EXTENT),
      rotation: 0,
    };
  }
  return {
    halfW: (f.fixtureSize?.x ?? 1) * FIXTURE_RADIUS,
    halfH: (f.fixtureSize?.y ?? 1) * FIXTURE_RADIUS,
    rotation: f.rotation || 0,
  };
}

/**
 * True when world point `p` lies inside a footprint centered at `center`
 * (rotation honored), grown by `pad` world px on every side so tiny fixtures
 * stay hoverable. Used for the swap hover zones, which stay at the fixtures'
 * pre-drag places even when the fixtures themselves move.
 */
export function pointInFootprint(p: WorldPoint, center: WorldPoint, fp: FixtureFootprint, pad = 0): boolean {
  const rad = (-fp.rotation * Math.PI) / 180;
  const dx = p.x - center.x;
  const dy = p.y - center.y;
  // Rotate the point into the footprint's local, axis-aligned frame.
  const lx = dx * Math.cos(rad) - dy * Math.sin(rad);
  const ly = dx * Math.sin(rad) + dy * Math.cos(rad);
  return Math.abs(lx) <= fp.halfW + pad && Math.abs(ly) <= fp.halfH + pad;
}

/**
 * Leaf fixtures covered by a selection — a fixture counts when it or any
 * ancestor group is selected (same rule the canvas uses for highlighting).
 */
export function selectedLeafFixtures(fixtures: Fixture[], selectedIds: Set<string | number>): Fixture[] {
  return fixtures.filter(f => isCoveredBySelection(f, selectedIds));
}

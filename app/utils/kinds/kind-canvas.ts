/**
 * Kind fixtures → 2D canvas payload (plan P5.2).
 *
 * The Rust canvas draws kind fixtures generically from world-pixel body
 * primitives, beam emitters and handles. This module transforms the
 * compiled (fixture-relative) geometry to world pixels and resolves style
 * colors (CSS colors and theme variables) to RGBA bytes.
 *
 * View faces (plan Phase 3): every kind-local point is projected for the
 * canvas face (`localProjector`: fixture-local → 3D world → face → world
 * pixels); flat top (no tilt / roll) keeps the classic 2D math exactly.
 */
import type { BodyPrimitive, BodyStyle, Vec2 } from '@pixelmapper/extension-api';
import type { Fixture } from '~/utils/engine/core/fixture';
import { FIXTURE_RADIUS, WORLD_HEIGHT, WORLD_WIDTH } from '~/utils/engine/constants';
import { canvasOrigin, isFlatTop, localProjector } from '~/utils/views/canvas-projection';
import { DEFAULT_VIEW_FACE, type ViewFace } from '~/utils/views/view-faces';

/** RGBA bytes. */
type Rgba = [number, number, number, number];

const colorCache = new Map<string, Rgba | null>();
let probe: CanvasRenderingContext2D | null | undefined;

/**
 * Resolves a CSS color (incl. `var(--token)`) to RGBA bytes; null when it
 * cannot be resolved (e.g. without a DOM).
 */
export function resolveCssColor(color: string | undefined, opacity = 1): Rgba | null {
  if (!color) return null;
  const key = `${color}|${opacity}`;
  if (colorCache.has(key)) return colorCache.get(key)!;
  let value = color.trim();
  const v = /^var\((--[\w-]+)\)$/.exec(value);
  if (v && typeof document !== 'undefined') value = getComputedStyle(document.documentElement).getPropertyValue(v[1]!).trim();
  let out: Rgba | null = null;
  if (probe === undefined) probe = typeof document !== 'undefined' ? document.createElement('canvas').getContext('2d') : null;
  if (probe && value) {
    // The 2D context normalizes any CSS color; one pixel fill yields the bytes.
    probe.clearRect(0, 0, 1, 1);
    probe.fillStyle = '#000000';
    probe.fillStyle = value;
    probe.fillRect(0, 0, 1, 1);
    const d = probe.getImageData(0, 0, 1, 1).data;
    out = [d[0]!, d[1]!, d[2]!, Math.round(d[3]! * opacity)];
  }
  colorCache.set(key, out);
  return out;
}

/** Clears cached colors (theme change). */
export function clearColorCache(): void {
  colorCache.clear();
}

/** Style → canvas style. */
function style(s: BodyStyle | undefined) {
  const opacity = s?.opacity ?? 1;
  return { stroke: resolveCssColor(s?.stroke, opacity), fill: resolveCssColor(s?.fill, opacity) };
}

/** Kind-local point → canvas world pixels (see `localProjector`). */
type Projector = (p: Vec2) => Vec2;

/**
 * One primitive in world pixels (rects become polygons under rotation or
 * projection; circles keep their radius, seen from the side they are not
 * foreshortened).
 */
function primitiveToWorld(f: Fixture, p: BodyPrimitive, proj: Projector, flat: boolean): Record<string, unknown> | null {
  const w = (q: Vec2): [number, number] => {
    const r = proj(q);
    return [r.x, r.y];
  };
  switch (p.type) {
    case 'polyline':
      return { type: 'polyline', points: p.points.map(w), closed: !!p.closed, width: p.width, style: style(p.style) };
    case 'polygon':
      return { type: 'polygon', points: p.points.map(w), style: style(p.style) };
    case 'circle':
      return { type: 'circle', center: w(p.center), radius: p.radius, style: style(p.style) };
    case 'rect': {
      if (flat && (f.rotation ?? 0) % 360 === 0) {
        const o = w({ x: p.rect.x, y: p.rect.y });
        return { type: 'rect', rect: [o[0], o[1], p.rect.w, p.rect.h], radius: p.radius ?? 0, style: style(p.style) };
      }
      const { x, y, w: rw, h: rh } = p.rect;
      return { type: 'polygon', points: [{ x, y }, { x: x + rw, y }, { x: x + rw, y: y + rh }, { x, y: y + rh }].map(w), style: style(p.style) };
    }
    case 'svg':
      // Kinds don't draw SVG bodies in 2D yet (custom SVG fixtures use the core SVG path).
      return null;
  }
}

/** Options of `kindCanvasFields`. */
export interface KindCanvasOptions {
  editMode: boolean;
  focusedHandle: string | null;
  /** View face of the canvas (default `top`). */
  face?: ViewFace;
}

/** World-pixel AABB of the projected compiled bounds (null without bounds). */
function projectedAabb(f: Fixture, proj: Projector): { minX: number; minY: number; maxX: number; maxY: number } | null {
  const b = f.kind?.compiled?.bounds;
  if (!b) return null;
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
 * Canvas fields that override the generic fixture payload for kind
 * fixtures: AABB-based placement (for culling, spatial index, labels),
 * world-pixel body + handles, per-beam emitters, the identity transform
 * (geometry is already in world pixels) and the depth of the origin.
 *
 * Handles are only emitted in `top`: dragging them maps the pointer back
 * with the inverse 2D kind transform, which has no meaning in a side face.
 * In top they are projected like the body so they sit on it even when the
 * fixture is tilted.
 */
export function kindCanvasFields(f: Fixture, opts: KindCanvasOptions) {
  const compiled = f.kind?.compiled;
  if (!compiled) return null;
  const face = opts.face ?? DEFAULT_VIEW_FACE;
  const proj = localProjector(f, face);
  const flat = isFlatTop(f, face);
  const origin = canvasOrigin(f, face);
  const box = projectedAabb(f, proj);
  const cx = box ? (box.minX + box.maxX) / 2 : origin.worldX * WORLD_WIDTH;
  const cy = box ? (box.minY + box.maxY) / 2 : origin.worldY * WORLD_HEIGHT;
  const emittersByBeam = new Map(f.beams.map((b) => {
    const pts = b.emitters ?? (b.offsetPx ? [b.offsetPx] : []);
    return [b.id, { emitters: pts.map((e) => { const r = proj(e); return [r.x, r.y]; }), emitterRadius: b.emitterRadius ?? 0 }];
  }));
  return {
    worldX: cx / WORLD_WIDTH,
    worldY: cy / WORLD_HEIGHT,
    width: box ? Math.max((box.maxX - box.minX) / 2, 8) / FIXTURE_RADIUS : f.fixtureSize.x,
    height: box ? Math.max((box.maxY - box.minY) / 2, 8) / FIXTURE_RADIUS : f.fixtureSize.y,
    transform: [1, 0, 0, 1] as [number, number, number, number],
    depth: origin.depth,
    editMode: opts.editMode,
    focusedHandle: opts.focusedHandle,
    body: compiled.body.map(p => primitiveToWorld(f, p, proj, flat)).filter(Boolean),
    handles: face === 'top'
      ? compiled.handles.map((h) => {
        const r = proj(h.pos);
        return { id: h.id, x: r.x, y: r.y, role: h.role };
      })
      : [],
    emittersByBeam,
  };
}

/** True when a kind fixture can enter edit mode (has non-anchor handles). */
export function hasEditHandles(f: Fixture): boolean {
  return !!f.kind?.compiled?.handles.some(h => h.role !== 'anchor');
}

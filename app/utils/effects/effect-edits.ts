/**
 * Pure edit operations on the motion and texture layers of an `Effect`
 * (design rules 15–17, 23, 24, 26, 28, 29; plan Phase 4). Steps live on the
 * chasers: see `step-edits.ts`.
 *
 * Every function returns a new effect and never mutates its input, so a
 * drag can recompute from the drag-start snapshot on every pointer move
 * (preview via `engineStore.previewEffect`) and commit one `SetEffect` with
 * that snapshot as `before` on release (rule 30).
 *
 * Positions are progress 0–1 of the layer section; rows are display rows
 * (every operation compacts rows first and last, rule 24).
 */
import type { ChannelChaserConfig } from '~/utils/engine/types';
import { createMotionSegment, createTextureArea } from './defaults';
import { compactRows, freeRow, PROGRESS_EPS, rowIsFree, rowOf, spansOverlap } from './element-rows';
import { cycleFor, effectSections, speedUnit } from './timing';
import type { Effect, LayerTiming, MotionKind, MotionSegment, Texture, TextureAnchor, TextureArea, Vec2 } from './types';

// ── Constants ────────────────────────────────────────────────────────────────

/** Layers whose elements live on the effect. */
export type ItemLayer = 'motion' | 'texture';

/** Shortest element in progress units, unless the caller passes its own (e.g. 1/16 beat ÷ section). */
export const MIN_ELEMENT_LENGTH = 1 / 64;

/** Start-point snapping of a new segment to the previous end point, in world units (rule 16). */
export const START_SNAP_TOLERANCE = 0.05;

/** Default length of an element created by double-click (rule 28), in progress units. */
export const DEFAULT_CREATE_LENGTH = 0.25;

/** Result of an operation that adds an element. */
export interface AddResult {
  effect: Effect;
  /** Id of the new element (select it, rule 14). */
  id: string;
}

// ── Internal helpers ─────────────────────────────────────────────────────────

type Item = MotionSegment | Texture;

/** Items of a layer (typed loosely; motion and texture share start/end/row). */
function itemsOf(effect: Effect, layer: ItemLayer): Item[] {
  return effect[layer].items;
}

/** New effect with the layer's items replaced (rows compacted). */
function withItems(effect: Effect, layer: ItemLayer, items: Item[]): Effect {
  const compacted = compactRows(items);
  return layer === 'motion'
    ? { ...effect, motion: { ...effect.motion, items: compacted as MotionSegment[] } }
    : { ...effect, texture: { ...effect.texture, items: compacted as Texture[] } };
}

/** Copies of the items one row lower (frees row 0 for a new top element). */
function shiftRowsDown<T extends Item>(items: readonly T[]): T[] {
  return items.map(it => ({ ...it, row: rowOf(it) + 1 }));
}

/** Clamps into [lo, hi] (hi wins when lo > hi). */
function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

/** Euclidean distance of two world points. */
function distance(a: Vec2, b: Vec2): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** Valid minimum length (positive, at most the whole section). */
function minLen(value: number | undefined): number {
  return value !== undefined && value > 0 ? Math.min(value, 1) : MIN_ELEMENT_LENGTH;
}

// ── Adding (rules 15–17, 28) ─────────────────────────────────────────────────

/** End point of a segment where the next one may start (travel: arrow tip, else its origin). */
export function segmentEndPoint(seg: MotionSegment): Vec2 {
  return seg.kind === 'travel' && seg.target ? seg.target : seg.origin;
}

/**
 * Adds a motion segment from a canvas gesture (rules 15/16): on an empty
 * layer it fills the section; otherwise the last segment of the first row
 * is halved and the new one takes the free half. The section length never
 * changes. When the gesture starts within `snapTolerance` (world units) of
 * the previous segment's end point (same view face), the new origin snaps onto it.
 */
export function addMotionSegment(effect: Effect, segment: MotionSegment, options: { snapTolerance?: number } = {}): AddResult {
  const items = compactRows(effect.motion.items);
  if (items.length === 0) {
    return { effect: withItems(effect, 'motion', [{ ...segment, start: 0, end: 1, row: 0 }]), id: segment.id };
  }
  // View faces: a segment continues the row of its own face. The first
  // segment of a face gets a new row over the whole section, so it runs at
  // the same time as the others (e.g. a top pattern plus a front sweep).
  // The new row goes on top of the stack (row 0), like a new layer, so its
  // blend mode applies to the existing segments.
  const face = segment.view ?? 'top';
  // A pulse has no "where": a drawn segment never continues a pulse's row
  // (it would cut the pulse in half and snap to its unused origin).
  const pulseRows = new Set(items.filter(it => it.kind === 'pulse').map(rowOf));
  const faceRows = items.filter(it => (it.view ?? 'top') === face).map(rowOf).filter(row => !pulseRows.has(row));
  if (faceRows.length === 0) {
    return { effect: withItems(effect, 'motion', [...shiftRowsDown(items), { ...segment, start: 0, end: 1, row: 0 }]), id: segment.id };
  }
  const targetRow = Math.min(...faceRows);
  // Last segment of that row (latest end, then latest start).
  let last: MotionSegment | null = null;
  for (const it of items) {
    if (rowOf(it) !== targetRow) continue;
    if (!last || it.end > last.end + PROGRESS_EPS || (Math.abs(it.end - last.end) <= PROGRESS_EPS && it.start > last.start)) last = it;
  }
  const prev = last!;
  const mid = (prev.start + prev.end) / 2;
  const tolerance = options.snapTolerance ?? START_SNAP_TOLERANCE;
  const endPoint = segmentEndPoint(prev);
  // Points of different view faces live in different projections: no snap across faces.
  const sameFace = (prev.view ?? 'top') === (segment.view ?? 'top');
  const origin = sameFace && distance(segment.origin, endPoint) <= tolerance ? { ...endPoint } : segment.origin;
  const added: MotionSegment = { ...segment, origin, start: mid, end: prev.end, row: targetRow };
  const next = items.map(it => (it.id === prev.id ? { ...it, end: mid } : it));
  return { effect: withItems(effect, 'motion', [...next, added]), id: segment.id };
}

/**
 * Adds a motion segment over the whole section on top of the stack (row 0,
 * the other rows move down), so it runs at the same time as the existing
 * segments and its blend mode applies to them: the one-shot Pulse tool.
 */
export function addSegmentOnTop(effect: Effect, segment: MotionSegment): AddResult {
  const items = compactRows(effect.motion.items);
  const added: MotionSegment = { ...segment, start: 0, end: 1, row: 0 };
  return { effect: withItems(effect, 'motion', [...shiftRowsDown(items), added]), id: segment.id };
}

/**
 * Adds a texture covering the whole section (rule 17 as changed by the
 * plan), on top of the stack (row 0, the other rows move down) so its blend
 * mode applies to the existing textures.
 *
 * A texture on an EMPTY texture layer adopts the longest layer length of
 * the effect (`adoptLongestLength`), so "decaying noise until bar 8" works
 * under an 8-bar motion without typing a length. Pass the steps chaser so
 * playing steps count too.
 */
export function addTexture(effect: Effect, texture: Texture, steps?: ChannelChaserConfig | null): AddResult {
  const items = compactRows(effect.texture.items);
  const span = { start: 0, end: 1 };
  const added: Texture = { ...texture, ...span, row: 0 };
  const base = items.length === 0 ? adoptLongestLength(effect, steps) : effect;
  return { effect: withItems(base, 'texture', [...shiftRowsDown(items), added]), id: texture.id };
}

/**
 * The texture layer takes the longest section of the other layers that have
 * content (playing steps, motion with segments): in the motion layer's unit
 * when it has segments, else in the steps' unit. Unchanged when no other
 * layer has content; the offset and playback stay.
 */
export function adoptLongestLength(effect: Effect, steps?: ChannelChaserConfig | null): Effect {
  const sections = effectSections({ ...effect, texture: { ...effect.texture, items: [] } }, steps);
  if (sections.length === 0) return effect;
  const unit = effect.motion.items.length > 0 ? speedUnit(effect.motion.timing.speed) : sections[0]!.unit;
  const length = cycleFor(sections, unit);
  if (!(length > 0)) return effect;
  const speed = effect.texture.timing.speed;
  const next = unit === 'time' ? { ...speed, mode: 'time' as const, timeMs: length } : { ...speed, mode: 'beat' as const, beatValue: length };
  return { ...effect, texture: { ...effect.texture, timing: { ...effect.texture.timing, speed: next } } };
}

/**
 * Double-click on an empty spot of the active group (rule 28): places
 * `element` at `pos` in `row` (default 0; `rowCount` = the "+" row) inside
 * the free gap around `pos`, `length` long at most. A spot that is already
 * occupied puts the element into a new row.
 */
export function createElementAt<T extends Item>(
  effect: Effect,
  layer: ItemLayer,
  element: T,
  pos: number,
  options: { row?: number; length?: number } = {},
): AddResult {
  const items = compactRows(itemsOf(effect, layer));
  const p = clamp(pos, 0, 1);
  let row = Math.max(0, Math.floor(options.row ?? 0));
  const inRow = (r: number) => items.filter(it => rowOf(it) === r);
  const covered = (r: number) => inRow(r).some(it => p > it.start + PROGRESS_EPS && p < it.end - PROGRESS_EPS);
  if (covered(row)) row = items.reduce((m, it) => Math.max(m, rowOf(it)), -1) + 1;
  // Free gap around pos in that row.
  let lo = 0;
  let hi = 1;
  for (const it of inRow(row)) {
    if (it.end <= p + PROGRESS_EPS) lo = Math.max(lo, it.end);
    if (it.start >= p - PROGRESS_EPS) hi = Math.min(hi, it.start);
  }
  const length = Math.min(options.length ?? DEFAULT_CREATE_LENGTH, hi - lo);
  const start = clamp(p, lo, hi - length);
  const added = { ...element, start, end: start + length, row } as T;
  return { effect: withItems(effect, layer, [...items, added]), id: element.id };
}

// ── Moving and resizing (rules 23, 24, 26) ───────────────────────────────────

/**
 * Moves an element to `start` keeping its length, inside 0..1 (rule 23).
 * `row` is the display row it is dropped on (default: its own). When that
 * row is free in the new range, the element joins it. When another row is
 * occupied there, the element gets a new row of its own next to it — above
 * it when dragged up, below it when dragged down — so dragging reorders the
 * stack (rows blend bottom → top, `element-blend.ts`). When its own row is
 * occupied in the new range, it moves to the first free row or a new one
 * (rule 24). Empty rows disappear.
 */
export function moveElement(effect: Effect, layer: ItemLayer, id: string, start: number, options: { row?: number } = {}): Effect {
  let items = compactRows(itemsOf(effect, layer));
  const el = items.find(it => it.id === id);
  if (!el) return effect;
  const len = el.end - el.start;
  const s = clamp(start, 0, 1 - len);
  const span = { start: s, end: s + len };
  const own = rowOf(el);
  const wanted = Math.max(0, Math.floor(options.row ?? own));
  let row: number;
  if (rowIsFree(items, wanted, span, id)) {
    row = wanted;
  } else if (wanted !== own) {
    // Insert a row next to the occupied one and shift the rows from there down.
    row = wanted > own ? wanted + 1 : wanted;
    items = items.map(it => (it.id !== id && rowOf(it) >= row ? { ...it, row: rowOf(it) + 1 } : it));
  } else {
    row = freeRow(items, span, id);
  }
  return withItems(effect, layer, items.map(it => (it.id === id ? { ...it, ...span, row } : it)));
}

/**
 * Drags the start or end edge of an element to `value` (rule 23). Edges
 * shared with a neighbour in the same row move together (rule 24, "teilen
 * sich die Grenze"); otherwise the edge stops at the neighbour. Every
 * element keeps at least `minLength`.
 */
export function resizeElement(
  effect: Effect,
  layer: ItemLayer,
  id: string,
  edge: 'start' | 'end',
  value: number,
  options: { minLength?: number } = {},
): Effect {
  const items = compactRows(itemsOf(effect, layer));
  const el = items.find(it => it.id === id);
  if (!el) return effect;
  const min = minLen(options.minLength);
  const row = items.filter(it => it.id !== id && rowOf(it) === rowOf(el));
  if (edge === 'start') {
    const shared = row.find(it => Math.abs(it.end - el.start) <= PROGRESS_EPS);
    const lo = shared ? shared.start + min : row.reduce((m, it) => (it.end <= el.start + PROGRESS_EPS ? Math.max(m, it.end) : m), 0);
    const v = clamp(value, Math.max(0, lo), el.end - min);
    return withItems(effect, layer, items.map((it) => {
      if (it.id === id) return { ...it, start: v };
      if (shared && it.id === shared.id) return { ...it, end: v };
      return it;
    }));
  }
  const shared = row.find(it => Math.abs(it.start - el.end) <= PROGRESS_EPS);
  const hi = shared ? shared.end - min : row.reduce((m, it) => (it.start >= el.end - PROGRESS_EPS ? Math.min(m, it.start) : m), 1);
  const v = clamp(value, el.start + min, Math.min(1, hi));
  return withItems(effect, layer, items.map((it) => {
    if (it.id === id) return { ...it, end: v };
    if (shared && it.id === shared.id) return { ...it, start: v };
    return it;
  }));
}

// ── Deleting and updating (rule 29) ──────────────────────────────────────────

/** Removes an element (rule 29); empty rows disappear. Unknown ids return the effect unchanged. */
export function deleteElement(effect: Effect, layer: ItemLayer, id: string): Effect {
  const items = itemsOf(effect, layer);
  if (!items.some(it => it.id === id)) return effect;
  return withItems(effect, layer, items.filter(it => it.id !== id));
}

/** Merges `patch` into a motion segment (panel / canvas handle edits). */
export function updateSegment(effect: Effect, id: string, patch: Partial<Omit<MotionSegment, 'id'>>): Effect {
  if (!effect.motion.items.some(s => s.id === id)) return effect;
  return withItems(effect, 'motion', effect.motion.items.map(s => (s.id === id ? { ...s, ...patch } : s)));
}

/** Merges `patch` into a texture. */
export function updateTexture(effect: Effect, id: string, patch: Partial<Omit<Texture, 'id'>>): Effect {
  if (!effect.texture.items.some(t => t.id === id)) return effect;
  return withItems(effect, 'texture', effect.texture.items.map(t => (t.id === id ? { ...t, ...patch } : t)));
}

// ── Kind change ──────────────────────────────────────────────────────────────

/** Default front of a kind (from `createMotionSegment`). */
function defaultFront(kind: MotionKind): MotionSegment['front'] {
  return createMotionSegment(kind).front;
}

/**
 * Changes the kind of a segment, keeping its origin and timing:
 * travel → expand turns the arrow length into the radius, expand → travel
 * turns the radius into an arrow to the right (to the left when it would
 * leave the canvas). A front that was the old kind's default becomes the new
 * kind's default; fields of the old kind are dropped (expand origins,
 * rotate arms / twist, the pass of kinds without one, the easing curve of
 * a pulse). Into and out of a pulse the envelope switches to the new
 * kind's default when it still is the old kind's default.
 */
export function changeSegmentKind(seg: MotionSegment, kind: MotionKind): MotionSegment {
  if (seg.kind === kind) return seg;
  const base = createMotionSegment(kind);
  const {
    target: _t, radius: _r, pattern: _p,
    origins, sequence, originMode, originCount, originSeed, arms, twist, pass, curve,
    ...rest
  } = seg;
  const next: MotionSegment = {
    ...rest,
    kind,
    front: seg.front === defaultFront(seg.kind) ? base.front : seg.front,
  };
  // Fields that still mean something in the new kind.
  if (kind === 'expand') Object.assign(next, dropUndefined({ origins, sequence, originMode, originCount, originSeed }));
  if (kind === 'rotate') Object.assign(next, dropUndefined({ arms, twist }));
  if (pass !== undefined && (kind === 'travel' || kind === 'expand' || kind === 'rotate')) next.pass = pass;
  if (curve !== undefined && kind !== 'pulse') next.curve = curve;
  const oldDefault = createMotionSegment(seg.kind).envelope;
  if ((kind === 'pulse' || seg.kind === 'pulse') && sameEnvelope(seg.envelope, oldDefault)) next.envelope = base.envelope;
  const reach = seg.kind === 'travel' && seg.target ? distance(seg.origin, seg.target) : seg.radius;
  if (kind === 'expand') next.radius = reach && reach > 0 ? reach : base.radius;
  if (kind === 'travel') {
    const r = reach && reach > 0 ? reach : distance(base.origin, base.target!);
    const x = seg.origin.x + r <= 1 ? seg.origin.x + r : seg.origin.x - r;
    next.target = { x: clamp(x, 0, 1), y: seg.origin.y };
  }
  if (kind === 'pattern') next.pattern = seg.pattern ?? base.pattern;
  return next;
}

/** Copy of `o` without its undefined fields (keeps absent fields absent). */
function dropUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** True when two envelopes are equal part by part. */
function sameEnvelope(a: MotionSegment['envelope'], b: MotionSegment['envelope']): boolean {
  return a.attack === b.attack && a.hold === b.hold && a.release === b.release && a.gap === b.gap && a.repeat === b.repeat;
}

/** `changeSegmentKind` applied to a segment of the effect. */
export function setSegmentKind(effect: Effect, id: string, kind: MotionKind): Effect {
  const seg = effect.motion.items.find(s => s.id === id);
  if (!seg || seg.kind === kind) return effect;
  return withItems(effect, 'motion', effect.motion.items.map(s => (s.id === id ? changeSegmentKind(s, kind) : s)));
}

// ── Layer length ─────────────────────────────────────────────────────────────

/**
 * Sets a layer's section length in its unit (beats or ms). Elements are
 * stored relative to the section, so they scale with it; only the timing
 * changes. Non-positive lengths are ignored.
 */
export function setLayerLength(effect: Effect, layer: ItemLayer, length: number): Effect {
  if (!(length > 0) || !Number.isFinite(length)) return effect;
  const timing = effect[layer].timing;
  const speed = timing.speed.mode === 'time' ? { ...timing.speed, timeMs: length } : { ...timing.speed, beatValue: length };
  return { ...effect, [layer]: { ...effect[layer], timing: { ...timing, speed } } };
}

/**
 * New timing of a layer (length, offset, unit or playback). When the
 * texture layer switches between beat and time mode, strobe rates are reset
 * to the new unit's default (`rate` is stored in the layer's unit: period in
 * beats, or Hz in time mode — a beat value read as Hz would be wrong).
 */
export function setLayerTiming(effect: Effect, layer: ItemLayer, timing: LayerTiming): Effect {
  const unitChanged = speedUnit(effect[layer].timing.speed) !== speedUnit(timing.speed);
  if (layer === 'motion') return { ...effect, motion: { ...effect.motion, timing } };
  const items = unitChanged
    ? effect.texture.items.map((t) => {
        if (t.kind !== 'strobe' || t.params.rate === undefined) return t;
        const { rate: _rate, ...params } = t.params;
        return { ...t, params };
      })
    : effect.texture.items;
  return { ...effect, texture: { ...effect.texture, timing, items } };
}

/**
 * Sets a texture's anchor (approved UX A-A). "In an area" gives the texture
 * the default area when it has none, so the canvas shows the rectangle
 * right away; the area is kept when the anchor changes again.
 */
export function setTextureAnchor(effect: Effect, id: string, anchor: TextureAnchor, defaultArea?: TextureArea): Effect {
  const t = effect.texture.items.find(it => it.id === id);
  if (!t) return effect;
  return updateTexture(effect, id, anchor === 'space' && !t.area ? { anchor, area: defaultArea ?? createTextureArea() } : { anchor });
}

/**
 * Default area for "In an area" (approved UX A-A): the right half of the
 * effect fixtures' bounding box, so the rectangle sits on the rig and its
 * handles stay reachable. Falls back to the world default without fixtures.
 */
export function areaOverFixtures(points: readonly Vec2[]): TextureArea {
  if (!points.length) return createTextureArea();
  const xs = points.map(p => p.x), ys = points.map(p => p.y);
  const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
  // Pad so single rows/columns still get a usable rectangle.
  const pad = 0.04;
  const x0 = (minX + maxX) / 2, x1 = maxX + pad, y0 = minY - pad, y1 = maxY + pad;
  return { center: { x: (x0 + x1) / 2, y: (y0 + y1) / 2 }, size: { x: x1 - x0, y: y1 - y0 } };
}

/** True when two elements of the same row overlap (invariant check for tests and callers). */
export function hasRowOverlap(items: readonly Item[]): boolean {
  return items.some((a, i) => items.some((b, j) => j > i && rowOf(a) === rowOf(b) && spansOverlap(a, b)));
}

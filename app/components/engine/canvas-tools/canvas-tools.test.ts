// @vitest-environment node
/**
 * Pure canvas-tool logic of the effect editor: hit-test gating (rules 5, 13),
 * motion gestures (rules 14–16) and glyph geometry / handle drags (G1, H).
 */
import { describe, it, expect } from 'vitest';
import { createEffect, createMotionSegment } from '~/utils/effects/defaults';
import type { Effect, MotionSegment, Vec2 } from '~/utils/effects/types';
import { canvasPointerOwner, canvasToolbarMode, showsMotionGlyphs } from './canvas-gating';
import { clampToWorld as clampToWorldForFaces, segmentFromGesture as segmentFromGestureForFaces } from './motion-gestures';
import {
  applyMotionGesture,
  DEFAULT_EXPAND_RADIUS,
  expandRadiusFor,
  MIN_ARROW_PX,
  segmentFromGesture,
} from './motion-gestures';
import {
  easeProgress,
  EASING_MARK_COUNT,
  glyphFor,
  handleDragPatch,
  handlesFor,
  rotateStartAngle,
  ROTATE_ARC_PX,
} from './glyph-geometry';
import { TAB_TOOLS, TOOLBAR_WIDTH_PX } from './tool-defs';
import { setPatternLine } from '~/utils/effects/pattern';

/** Identity-ish projection: normalized → 1000 px world, no camera offset. */
const project = (p: Vec2) => ({ x: p.x * 1000, y: p.y * 1000 });

/** Fresh empty color effect. */
function effect(): Effect {
  return createEffect('color', 'motion', ['a', 'b']);
}

// ── Gating ───────────────────────────────────────────────────────────────────

describe('canvas gating (rules 5, 13)', () => {
  it('leaves the canvas to the fixtures while no effect is shown', () => {
    for (const activeTab of ['steps', 'motion', 'texture'] as const) {
      expect(canvasPointerOwner({ effectId: null, activeTab })).toBe('fixtures');
      expect(canvasToolbarMode({ effectId: null, activeTab })).toBe('alignment');
      expect(showsMotionGlyphs({ effectId: null, activeTab })).toBe(false);
    }
  });

  it('keeps fixtures selectable in the Steps tab', () => {
    expect(canvasPointerOwner({ effectId: 'e', activeTab: 'steps' })).toBe('fixtures');
    expect(canvasToolbarMode({ effectId: 'e', activeTab: 'steps' })).toBe('effect');
  });

  it('offers the effect tools while an effect is shown (in every view face)', () => {
    expect(canvasToolbarMode({ effectId: 'e', activeTab: 'motion' })).toBe('effect');
  });

  it('gives the pointer to the effect in the Motion and Texture tabs', () => {
    expect(canvasPointerOwner({ effectId: 'e', activeTab: 'motion' })).toBe('effect');
    expect(canvasPointerOwner({ effectId: 'e', activeTab: 'texture' })).toBe('effect');
  });

  it('shows motion glyphs only in the Motion tab', () => {
    expect(showsMotionGlyphs({ effectId: 'e', activeTab: 'motion' })).toBe(true);
    expect(showsMotionGlyphs({ effectId: 'e', activeTab: 'steps' })).toBe(false);
    expect(showsMotionGlyphs({ effectId: 'e', activeTab: 'texture' })).toBe(false);
  });
});

describe('toolbar content (4A)', () => {
  it('starts every tab with Select and hides tools that do nothing yet', () => {
    expect(TAB_TOOLS.steps.map(t => t.id)).toEqual(['select', 'gradient']);
    expect(TAB_TOOLS.motion.map(t => t.id)).toEqual(['select', 'arrow', 'point', 'rotate', 'pattern', 'pulse']);
    // Pulse is the Motion tab's one-shot (no canvas gesture).
    expect(TAB_TOOLS.motion.filter(t => t.oneShot).map(t => t.id)).toEqual(['pulse']);
    expect(TAB_TOOLS.texture.map(t => t.id)).toEqual(['select', 'noise', 'sparkle', 'strobe']);
    expect(TAB_TOOLS.texture.slice(1).every(t => t.oneShot)).toBe(true);
  });

  it('has the fixed TB-A width of 211 px (Motion: 6 tools)', () => {
    expect(TOOLBAR_WIDTH_PX).toBe(211);
  });

  it('uses the approved Phase 5 tooltips', () => {
    expect(TAB_TOOLS.steps[1]!.tooltip).toBe('Gradient · drag to blend this step');
    expect(TAB_TOOLS.motion[4]!.tooltip).toBe('Pattern · drag a line to set the order');
    expect(TAB_TOOLS.texture[2]!.tooltip).toBe('Sparkle · click to add Sparkle');
    expect(TAB_TOOLS.texture[3]!.tooltip).toBe('Wave · click to add Wave');
  });

  it('names tool and gesture in the tooltip', () => {
    expect(TAB_TOOLS.motion[1]!.tooltip).toBe('Arrow · drag to add Travel');
  });
});

// ── Gestures ─────────────────────────────────────────────────────────────────

describe('motion gestures (rules 14–16)', () => {
  it('does not create an arrow from a click', () => {
    const g = { tool: 'arrow' as const, start: { x: 0.2, y: 0.2 }, end: { x: 0.2, y: 0.2 }, dragPx: MIN_ARROW_PX - 1 };
    expect(segmentFromGesture(g)).toBeNull();
    expect(applyMotionGesture(effect(), g)).toBeNull();
  });

  it('creates a travel from a dragged arrow that fills an empty layer (rule 15)', () => {
    const res = applyMotionGesture(effect(), { tool: 'arrow', start: { x: 0.1, y: 0.5 }, end: { x: 0.9, y: 0.5 }, dragPx: 400 })!;
    const seg = res.effect.motion.items[0]!;
    expect(res.effect.motion.items).toHaveLength(1);
    expect(seg.id).toBe(res.id);
    expect(seg.kind).toBe('travel');
    expect(seg.origin).toEqual({ x: 0.1, y: 0.5 });
    expect(seg.target).toEqual({ x: 0.9, y: 0.5 });
    expect([seg.start, seg.end]).toEqual([0, 1]);
  });

  it('clamps gesture points into the world', () => {
    const seg = segmentFromGesture({ tool: 'arrow', start: { x: -0.2, y: 0.5 }, end: { x: 1.4, y: 0.5 }, dragPx: 900 })!;
    expect(seg.origin.x).toBe(0);
    expect(seg.target!.x).toBe(1);
  });

  it('halves the last segment and snaps the start onto its end point (rule 16)', () => {
    const first = applyMotionGesture(effect(), { tool: 'arrow', start: { x: 0.1, y: 0.5 }, end: { x: 0.5, y: 0.5 }, dragPx: 200 })!;
    const second = applyMotionGesture(first.effect, { tool: 'arrow', start: { x: 0.51, y: 0.5 }, end: { x: 0.9, y: 0.2 }, dragPx: 200 })!;
    const [a, b] = second.effect.motion.items as [MotionSegment, MotionSegment];
    expect([a.start, a.end]).toEqual([0, 0.5]);
    expect([b.start, b.end]).toEqual([0.5, 1]);
    expect(b.origin).toEqual({ x: 0.5, y: 0.5 });
  });

  it('creates an expand whose radius reaches the farthest fixture', () => {
    const pts = [{ x: 0.5, y: 0.5 }, { x: 0.8, y: 0.9 }];
    expect(expandRadiusFor({ x: 0.5, y: 0.5 }, pts)).toBeCloseTo(0.5);
    expect(expandRadiusFor({ x: 0.5, y: 0.5 }, [])).toBe(DEFAULT_EXPAND_RADIUS);
    const seg = segmentFromGesture({ tool: 'point', start: { x: 0.5, y: 0.5 }, end: { x: 0.5, y: 0.5 }, dragPx: 0 }, pts)!;
    expect(seg.kind).toBe('expand');
    expect(seg.radius).toBeCloseTo(0.5);
  });

  it('creates a rotate around the clicked center, starting at +x', () => {
    const res = applyMotionGesture(effect(), { tool: 'rotate', start: { x: 0.3, y: 0.4 }, end: { x: 0.3, y: 0.4 }, dragPx: 0 })!;
    const seg = res.effect.motion.items[0]!;
    expect(seg.kind).toBe('rotate');
    expect(seg.origin).toEqual({ x: 0.3, y: 0.4 });
    expect(rotateStartAngle(seg)).toBeCloseTo(0);
  });

  it('keeps the rotate direction when its center snaps', () => {
    const first = applyMotionGesture(effect(), { tool: 'arrow', start: { x: 0.1, y: 0.5 }, end: { x: 0.5, y: 0.5 }, dragPx: 200 })!;
    const res = applyMotionGesture(first.effect, { tool: 'rotate', start: { x: 0.52, y: 0.51 }, end: { x: 0.52, y: 0.51 }, dragPx: 0 })!;
    const seg = res.effect.motion.items.find(s => s.id === res.id)!;
    expect(seg.origin).toEqual({ x: 0.5, y: 0.5 });
    expect(seg.target!.x - seg.origin.x).toBeCloseTo(0.1);
    expect(seg.target!.y - seg.origin.y).toBeCloseTo(0);
  });
});

// ── Glyphs ───────────────────────────────────────────────────────────────────

describe('glyph geometry (G1, H)', () => {
  it('draws easing marks only when easing is not linear', () => {
    const linear = createMotionSegment('travel', { origin: { x: 0, y: 0.5 }, target: { x: 1, y: 0.5 } });
    expect((glyphFor(linear, project, 1000) as { marks: unknown[] }).marks).toHaveLength(0);
    const eased = { ...linear, easing: 'ease-in' as const };
    const marks = (glyphFor(eased, project, 1000) as { marks: { x1: number }[] }).marks;
    expect(marks).toHaveLength(EASING_MARK_COUNT);
    // Ease-in: the first marks crowd near the start.
    expect(marks[1]!.x1 - marks[0]!.x1).toBeLessThan(marks[6]!.x1 - marks[5]!.x1);
  });

  it('matches the engine easing curves', () => {
    expect(easeProgress('linear', 0.3)).toBeCloseTo(0.3);
    expect(easeProgress('ease-out', 0.5)).toBeCloseTo(0.75);
    expect(easeProgress('ease-in-out', 0.25)).toBeCloseTo(0.125);
  });

  it('gives each kind a round move handle and its size handle', () => {
    const travel = glyphFor(createMotionSegment('travel'), project, 1000)!;
    expect(handlesFor(travel).map(h => [h.role, h.shape])).toEqual([['origin', 'round'], ['target', 'tip']]);
    const expand = glyphFor(createMotionSegment('expand', { origin: { x: 0.5, y: 0.5 }, radius: 0.2 }), project, 1000)!;
    const hs = handlesFor(expand);
    expect(hs.map(h => [h.role, h.shape])).toEqual([['origin', 'round'], ['radius', 'square']]);
    expect(hs[1]).toMatchObject({ x: 700, y: 500 });
    const rotate = glyphFor(createMotionSegment('rotate', { origin: { x: 0.5, y: 0.5 }, target: { x: 0.5, y: 0.6 } }), project, 1000)!;
    expect(handlesFor(rotate)[1]).toMatchObject({ role: 'angle', shape: 'square' });
    expect(handlesFor(rotate)[1]!.y).toBeCloseTo(500 + ROTATE_ARC_PX);
  });

  it('draws a pattern as its order line (none without a drawn line)', () => {
    expect(glyphFor(createMotionSegment('pattern'), project, 1000)).toBeNull();
    const seg = setPatternLine(createMotionSegment('pattern'), { x: 0.1, y: 0.5 }, { x: 0.9, y: 0.5 });
    const g = glyphFor(seg, project, 1000)!;
    expect(g.kind).toBe('pattern');
    expect(handlesFor(g).map(h => [h.role, h.shape])).toEqual([['lineFrom', 'round'], ['lineTo', 'tip']]);
  });

  it('moves a pattern line end and re-orders by the line (ranks cleared)', () => {
    const seg = { ...setPatternLine(createMotionSegment('pattern'), { x: 0.1, y: 0.5 }, { x: 0.9, y: 0.5 }) };
    seg.pattern = { ...seg.pattern!, ranks: { a: 0 } };
    const patch = handleDragPatch(seg, 'lineTo', { x: 0.9, y: 0.1 });
    expect(patch.pattern!.line).toEqual({ from: { x: 0.1, y: 0.5 }, to: { x: 0.9, y: 0.1 } });
    expect(patch.pattern!.ranks).toBeUndefined();
    expect(patch.pattern!.order).toBe('drawn');
  });

  it('maps handle drags onto the segment', () => {
    const exp = createMotionSegment('expand', { origin: { x: 0.5, y: 0.5 }, radius: 0.2 });
    expect(handleDragPatch(exp, 'radius', { x: 0.5, y: 0.8 }).radius).toBeCloseTo(0.3);
    expect(handleDragPatch(exp, 'radius', { x: 0.5, y: 0.5 }).radius).toBeGreaterThan(0);
    expect(handleDragPatch(exp, 'origin', { x: 1.3, y: 0.2 })).toEqual({ origin: { x: 1, y: 0.2 } });
    const rot = createMotionSegment('rotate', { origin: { x: 0.5, y: 0.5 }, target: { x: 0.6, y: 0.5 } });
    const moved = handleDragPatch(rot, 'origin', { x: 0.2, y: 0.2 });
    expect(moved.target!.x).toBeCloseTo(0.3);
    const angle = handleDragPatch(rot, 'angle', { x: 0.5, y: 0.1 });
    expect(rotateStartAngle({ ...rot, ...angle })).toBeCloseTo(-Math.PI / 2);
    expect(handleDragPatch(rot, 'angle', { x: 0.5, y: 0.5 })).toEqual({});
  });
});

// ── View faces: gesture bounds ───────────────────────────────────────────────

describe('clampToWorld per view face', () => {
  it('keeps 0–1 on both axes in top', () => {
    expect(clampToWorldForFaces({ x: 1.2, y: -0.3 }, 'top')).toEqual({ x: 1, y: 0 });
  });
  it('allows any height above the floor in side faces', () => {
    // Above the floor = negative v; below the floor clamps to the ground line.
    expect(clampToWorldForFaces({ x: 0.4, y: -0.3 }, 'right')).toEqual({ x: 0.4, y: -0.3 });
    expect(clampToWorldForFaces({ x: -0.1, y: 0.2 }, 'front')).toEqual({ x: 0, y: 0 });
  });
  it('creates a side-face arrow above the floor', () => {
    const seg = segmentFromGestureForFaces({ tool: 'arrow', face: 'right', start: { x: 0.5, y: -0.4 }, end: { x: 0.5, y: 0 }, dragPx: 100 });
    expect(seg?.origin).toEqual({ x: 0.5, y: -0.4 });
    expect(seg?.target).toEqual({ x: 0.5, y: 0 });
  });
});

describe('world bounds around fixtures outside the room', () => {
  it('keeps the room as the minimum and grows it around the fixtures with a margin', async () => {
    const { worldBoundsAround, UNIT_WORLD, WORLD_FIXTURE_MARGIN } = await import('./motion-gestures');
    expect(worldBoundsAround([])).toEqual(UNIT_WORLD);
    expect(worldBoundsAround([{ x: 0.5, y: 0.5 }])).toEqual(UNIT_WORLD);
    const b = worldBoundsAround([{ x: 1.45, y: 0.5 }, { x: 2.05, y: 2.48 }]);
    expect(b).toEqual({ minX: 0, maxX: 2.05 + WORLD_FIXTURE_MARGIN, minY: 0, maxY: 2.48 + WORLD_FIXTURE_MARGIN });
  });

  it('lets arrows and handles reach fixtures outside the 0–1 room (was clamped to x, y ≤ 1)', async () => {
    const { worldBoundsAround, segmentFromGesture } = await import('./motion-gestures');
    const { handleDragPatch } = await import('./glyph-geometry');
    const bounds = worldBoundsAround([{ x: 1.5, y: 0.5 }, { x: 2, y: 2.5 }]);
    const seg = segmentFromGesture({ tool: 'arrow', face: 'top', start: { x: 1.5, y: 0.6 }, end: { x: 1.9, y: 2.3 }, dragPx: 200, bounds })!;
    expect(seg.origin).toEqual({ x: 1.5, y: 0.6 });
    expect(seg.target).toEqual({ x: 1.9, y: 2.3 });
    expect(handleDragPatch(seg, 'target', { x: 1.7, y: 2.4 }, 'top', bounds)).toEqual({ target: { x: 1.7, y: 2.4 } });
    // Beyond the margin the point still stops at the bounds.
    expect(handleDragPatch(seg, 'origin', { x: 9, y: -3 }, 'top', bounds)).toEqual({ origin: { x: bounds.maxX, y: 0 } });
    // Without bounds the old room clamp holds.
    expect(handleDragPatch(seg, 'target', { x: 1.7, y: 2.4 })).toEqual({ target: { x: 1, y: 1 } });
  });
});

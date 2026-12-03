// @vitest-environment node
/**
 * Edit operations on motion and texture (rules 15–17, 23, 24, 26, 28, 29)
 * and the "Darf nie passieren" rule "adding an element changes the section
 * length".
 */
import { describe, expect, it } from 'vitest';
import { cloneEffect, createEffect, createMotionSegment, createTexture } from './defaults';
import {
  addMotionSegment, addTexture, changeSegmentKind, createElementAt, deleteElement, hasRowOverlap,
  areaOverFixtures, moveElement, resizeElement, setLayerLength, setLayerTiming, setSegmentKind, setTextureAnchor, updateSegment, updateTexture,
} from './effect-edits';
import type { ChannelChaserConfig } from '~/utils/engine/types';
import type { Effect, MotionSegment } from './types';

/** Effect with the given motion segments. */
function withSegments(...segments: MotionSegment[]): Effect {
  const e = createEffect('color', 'motion', [1], 'e');
  e.motion.items = segments;
  return e;
}

/** [id, start, end, row] of every segment. */
function spans(e: Effect, layer: 'motion' | 'texture' = 'motion') {
  return e[layer].items.map(s => [s.id, s.start, s.end, s.row]);
}

describe('addMotionSegment (rules 15, 16)', () => {
  it('fills an empty layer', () => {
    const { effect, id } = addMotionSegment(withSegments(), createMotionSegment('travel', { id: 'a', start: 0.3, end: 0.4, row: 2 }));
    expect(id).toBe('a');
    expect(spans(effect)).toEqual([['a', 0, 1, 0]]);
  });

  it('puts the first segment of another view face in a new parallel row on top', () => {
    // A top pattern plus a front sweep run at the same time (towers use case).
    const before = withSegments(createMotionSegment('pattern', { id: 'a' }));
    const front = addMotionSegment(before, createMotionSegment('travel', { id: 'b', view: 'front' })).effect;
    expect(spans(front)).toEqual([['a', 0, 1, 1], ['b', 0, 1, 0]]);
    // A further front segment continues the front row; top stays untouched.
    const more = addMotionSegment(front, createMotionSegment('travel', { id: 'c', view: 'front' })).effect;
    expect(spans(more)).toEqual([['a', 0, 1, 1], ['b', 0, 0.5, 0], ['c', 0.5, 1, 0]]);
  });

  it('halves the last segment and takes the free half; the section length stays', () => {
    const before = withSegments(createMotionSegment('travel', { id: 'a' }));
    const { effect } = addMotionSegment(before, createMotionSegment('expand', { id: 'b', origin: { x: 0.2, y: 0.2 } }));
    expect(spans(effect)).toEqual([['a', 0, 0.5, 0], ['b', 0.5, 1, 0]]);
    expect(effect.motion.timing).toEqual(before.motion.timing);
    const third = addMotionSegment(effect, createMotionSegment('expand', { id: 'c', origin: { x: 0.2, y: 0.2 } })).effect;
    expect(spans(third)).toEqual([['a', 0, 0.5, 0], ['b', 0.5, 0.75, 0], ['c', 0.75, 1, 0]]);
  });

  it('snaps the start point to the previous end point when near', () => {
    const prev = createMotionSegment('travel', { id: 'a', origin: { x: 0, y: 0.5 }, target: { x: 0.8, y: 0.5 } });
    const near = addMotionSegment(withSegments(prev), createMotionSegment('travel', { id: 'b', origin: { x: 0.82, y: 0.52 } })).effect;
    expect(near.motion.items[1]!.origin).toEqual({ x: 0.8, y: 0.5 });
    const far = addMotionSegment(withSegments(prev), createMotionSegment('travel', { id: 'b', origin: { x: 0.5, y: 0.1 } })).effect;
    expect(far.motion.items[1]!.origin).toEqual({ x: 0.5, y: 0.1 });
  });

  it('does not mutate the input', () => {
    const before = withSegments(createMotionSegment('travel', { id: 'a' }));
    const copy = cloneEffect(before);
    addMotionSegment(before, createMotionSegment('travel', { id: 'b' }));
    expect(before).toEqual(copy);
  });
});

describe('addTexture (rule 17 changed)', () => {
  it('covers the whole section in a new row on top of the stack', () => {
    let e = createEffect('color', 'motion', [1]);
    e = addTexture(e, createTexture('noise', { id: 't1', start: 0.4, end: 0.5 })).effect;
    e = addTexture(e, createTexture('noise', { id: 't2' })).effect;
    expect(spans(e, 'texture')).toEqual([['t1', 0, 1, 1], ['t2', 0, 1, 0]]);
  });

  it('on an empty texture layer adopts the longest layer length (QA: noise until bar 8)', () => {
    const e = withSegments(createMotionSegment('travel', { id: 'a' }));
    e.motion.timing.speed.beatValue = 32;
    const added = addTexture(e, createTexture('noise', { id: 't' })).effect;
    expect(added.texture.timing.speed).toMatchObject({ mode: 'beat', beatValue: 32 });
    // Playing steps count too (4 × 4 beats = 16 < 32 stays 32; 4 × 16 = 64 wins).
    const steps: ChannelChaserConfig = {
      stepValues: [0, 0, 0, 0], stepsCount: 4, activeEditStep: 0, isPlaying: true,
      stepDuration: { mode: 'beat', timeMs: 500, beatValue: 16, beatOffset: 0 },
      fadeDuration: { mode: 'beat', timeMs: 0, beatValue: 0, beatOffset: 0 },
      playback: 'loop', cycle: 0,
    };
    expect(addTexture(e, createTexture('noise'), steps).effect.texture.timing.speed.beatValue).toBe(64);
  });

  it('adopts a time-mode motion length and unit', () => {
    const e = withSegments(createMotionSegment('travel', { id: 'a' }));
    e.motion.timing.speed = { mode: 'time', timeMs: 6000, beatValue: 8, beatOffset: 0 };
    expect(addTexture(e, createTexture('noise')).effect.texture.timing.speed).toMatchObject({ mode: 'time', timeMs: 6000 });
  });

  it('keeps the length when the texture layer has textures or nothing else has content', () => {
    const empty = createEffect('color', 'motion', [1]);
    expect(addTexture(empty, createTexture('noise')).effect.texture.timing).toEqual(empty.texture.timing);
    let e = withSegments(createMotionSegment('travel', { id: 'a' }));
    e = addTexture(e, createTexture('noise')).effect;
    e.motion.timing.speed.beatValue = 64;
    expect(addTexture(e, createTexture('noise')).effect.texture.timing.speed.beatValue).toBe(8);
  });
});

describe('setLayerTiming', () => {
  it('resets strobe rates when the texture layer switches unit, keeps them otherwise', () => {
    const e = createEffect('color', 'motion', [1]);
    e.texture.items = [createTexture('strobe', { id: 's', params: { rate: 0.125, flash: 0.3, scatter: 0 } })];
    const longer = setLayerTiming(e, 'texture', { ...e.texture.timing, speed: { ...e.texture.timing.speed, beatValue: 16 } });
    expect(longer.texture.items[0]!.params.rate).toBe(0.125);
    const time = setLayerTiming(e, 'texture', { ...e.texture.timing, speed: { ...e.texture.timing.speed, mode: 'time' } });
    expect(time.texture.items[0]!.params).toEqual({ flash: 0.3, scatter: 0 });
    expect(time.texture.timing.speed.mode).toBe('time');
  });
});

describe('setTextureAnchor', () => {
  it('"In an area" creates the default area once; other anchors keep it', () => {
    const e = createEffect('color', 'motion', [1]);
    e.texture.items = [createTexture('noise', { id: 't' })];
    const space = setTextureAnchor(e, 't', 'space');
    expect(space.texture.items[0]!.area).toEqual({ center: { x: 0.5, y: 0.5 }, size: { x: 0.5, y: 0.5 } });
    const moved = updateTexture(space, 't', { area: { center: { x: 0.2, y: 0.2 }, size: { x: 0.1, y: 0.1 } } });
    const front = setTextureAnchor(moved, 't', 'front');
    expect(front.texture.items[0]!.anchor).toBe('front');
    expect(setTextureAnchor(front, 't', 'space').texture.items[0]!.area!.center).toEqual({ x: 0.2, y: 0.2 });
  });

  it('uses the given default area (right half of the rig)', () => {
    const e = createEffect('color', 'motion', [1]);
    e.texture.items = [createTexture('noise', { id: 't' })];
    const area = areaOverFixtures([{ x: 0.2, y: 0.4 }, { x: 0.6, y: 0.6 }]);
    expect(area.center.x).toBeCloseTo(0.52);
    expect(area.center.y).toBeCloseTo(0.5);
    expect(area.size.x).toBeCloseTo(0.24);
    expect(area.size.y).toBeCloseTo(0.28);
    expect(setTextureAnchor(e, 't', 'space', area).texture.items[0]!.area).toEqual(area);
    expect(areaOverFixtures([])).toEqual({ center: { x: 0.5, y: 0.5 }, size: { x: 0.5, y: 0.5 } });
  });
});

describe('createElementAt (rule 28)', () => {
  it('places the element at the position inside the free gap', () => {
    const e = withSegments(createMotionSegment('travel', { id: 'a', start: 0, end: 0.5 }));
    const { effect } = createElementAt(e, 'motion', createMotionSegment('expand', { id: 'b' }), 0.9);
    expect(spans(effect)[1]).toEqual(['b', 0.75, 1, 0]);
    const small = createElementAt(e, 'motion', createMotionSegment('expand', { id: 'b' }), 0.6).effect;
    expect(spans(small)[1]).toEqual(['b', 0.6, 0.85, 0]);
  });

  it('goes to a new row on an occupied spot, and into the "+" row when asked', () => {
    const e = withSegments(createMotionSegment('travel', { id: 'a', start: 0, end: 0.5 }));
    expect(spans(createElementAt(e, 'motion', createMotionSegment('expand', { id: 'b' }), 0.2).effect)[1]).toEqual(['b', 0.2, 0.45, 1]);
    const plus = createElementAt(e, 'motion', createMotionSegment('expand', { id: 'b' }), 0.2, { row: 1, length: 0.1 }).effect.motion.items[1]!;
    expect([plus.start, plus.row]).toEqual([0.2, 1]);
    expect(plus.end).toBeCloseTo(0.3);
  });

  it('works for textures', () => {
    const e = createEffect('color', 'motion', [1]);
    const { effect, id } = createElementAt(e, 'texture', createTexture('noise', { id: 't' }), 0.5);
    expect(id).toBe('t');
    expect(spans(effect, 'texture')).toEqual([['t', 0.5, 0.75, 0]]);
  });
});

describe('moveElement (rules 23, 24)', () => {
  const ab = () => withSegments(
    createMotionSegment('travel', { id: 'a', start: 0, end: 0.25 }),
    createMotionSegment('travel', { id: 'b', start: 0.5, end: 1 }),
  );

  it('moves keeping the length, inside 0..1', () => {
    expect(spans(moveElement(ab(), 'motion', 'a', 0.25))[0]).toEqual(['a', 0.25, 0.5, 0]);
    expect(spans(moveElement(ab(), 'motion', 'b', 0.9))[1]).toEqual(['b', 0.5, 1, 0]);
    expect(spans(moveElement(ab(), 'motion', 'a', -1))[0]).toEqual(['a', 0, 0.25, 0]);
  });

  it('dropping onto an occupied range puts it into a new row; leaving it compacts the row away', () => {
    const onto = moveElement(ab(), 'motion', 'a', 0.6);
    expect(spans(onto)).toEqual([['a', 0.6, 0.85, 1], ['b', 0.5, 1, 0]]);
    expect(hasRowOverlap(onto.motion.items)).toBe(false);
    const back = moveElement(onto, 'motion', 'a', 0.1, { row: 0 });
    expect(spans(back)).toEqual([['a', 0.1, 0.35, 0], ['b', 0.5, 1, 0]]);
  });

  it('moves into a free existing row and compacts empty rows', () => {
    const e = withSegments(
      createMotionSegment('travel', { id: 'a', start: 0, end: 1, row: 0 }),
      createMotionSegment('travel', { id: 'b', start: 0, end: 0.5, row: 1 }),
      createMotionSegment('travel', { id: 'c', start: 0, end: 0.5, row: 2 }),
    );
    // Dropped on its own row it stays; dropped on row 1 next to b it moves there.
    expect(spans(moveElement(e, 'motion', 'c', 0.5))[2]).toEqual(['c', 0.5, 1, 2]);
    const moved = moveElement(e, 'motion', 'c', 0.5, { row: 1 });
    expect(spans(moved)[2]).toEqual(['c', 0.5, 1, 1]);
    // Row 2 is empty now and disappears.
    expect(Math.max(...moved.motion.items.map(s => s.row))).toBe(1);
  });

  it('dropping onto another occupied row reorders the stack', () => {
    const stack = () => withSegments(
      createMotionSegment('travel', { id: 'a', start: 0, end: 1, row: 0 }),
      createMotionSegment('travel', { id: 'b', start: 0, end: 1, row: 1 }),
      createMotionSegment('travel', { id: 'c', start: 0, end: 1, row: 2 }),
    );
    // Dragged down onto b: a goes below b (b now on top).
    expect(spans(moveElement(stack(), 'motion', 'a', 0, { row: 1 })).map(r => r[3])).toEqual([1, 0, 2]);
    // Dragged down onto c: a becomes the bottom row.
    expect(spans(moveElement(stack(), 'motion', 'a', 0, { row: 2 })).map(r => r[3])).toEqual([2, 0, 1]);
    // Dragged up onto a: c becomes the top row.
    const up = moveElement(stack(), 'motion', 'c', 0, { row: 0 });
    expect(spans(up).map(r => r[3])).toEqual([1, 2, 0]);
    expect(hasRowOverlap(up.motion.items)).toBe(false);
  });

  it('ignores unknown ids', () => {
    const e = ab();
    expect(moveElement(e, 'motion', 'x', 0.3)).toBe(e);
  });
});

describe('resizeElement (rules 23, 24)', () => {
  it('moves a shared boundary together with the neighbour', () => {
    const e = withSegments(
      createMotionSegment('travel', { id: 'a', start: 0, end: 0.5 }),
      createMotionSegment('travel', { id: 'b', start: 0.5, end: 1 }),
    );
    expect(spans(resizeElement(e, 'motion', 'a', 'end', 0.7))).toEqual([['a', 0, 0.7, 0], ['b', 0.7, 1, 0]]);
    expect(spans(resizeElement(e, 'motion', 'b', 'start', 0.3))).toEqual([['a', 0, 0.3, 0], ['b', 0.3, 1, 0]]);
    // Neither side goes below the minimum length.
    expect(spans(resizeElement(e, 'motion', 'a', 'end', 1, { minLength: 0.1 }))[0]).toEqual(['a', 0, 0.9, 0]);
  });

  it('stops at a neighbour that does not share the edge, and at 0..1', () => {
    const e = withSegments(
      createMotionSegment('travel', { id: 'a', start: 0, end: 0.25 }),
      createMotionSegment('travel', { id: 'b', start: 0.5, end: 0.75 }),
    );
    expect(spans(resizeElement(e, 'motion', 'a', 'end', 0.6))[0]).toEqual(['a', 0, 0.5, 0]);
    expect(spans(resizeElement(e, 'motion', 'b', 'end', 2))[1]).toEqual(['b', 0.5, 1, 0]);
    expect(spans(resizeElement(e, 'motion', 'b', 'start', 0.75, { minLength: 0.05 }))[1]).toEqual(['b', 0.7, 0.75, 0]);
  });
});

describe('delete and update (rule 29)', () => {
  it('deletes an element and compacts rows', () => {
    const e = withSegments(
      createMotionSegment('travel', { id: 'a', start: 0, end: 1, row: 0 }),
      createMotionSegment('travel', { id: 'b', start: 0, end: 1, row: 1 }),
    );
    expect(spans(deleteElement(e, 'motion', 'a'))).toEqual([['b', 0, 1, 0]]);
    expect(deleteElement(e, 'motion', 'x')).toBe(e);
  });

  it('patches segments and textures', () => {
    const e = withSegments(createMotionSegment('travel', { id: 'a' }));
    e.texture.items = [createTexture('noise', { id: 't' })];
    expect(updateSegment(e, 'a', { strength: 0.5 }).motion.items[0]!.strength).toBe(0.5);
    expect(updateTexture(e, 't', { anchor: 'front' }).texture.items[0]!.anchor).toBe('front');
  });
});

describe('changeSegmentKind', () => {
  it('travel → expand keeps the origin; the arrow length becomes the radius', () => {
    const seg = createMotionSegment('travel', { id: 'a', origin: { x: 0.2, y: 0.5 }, target: { x: 0.5, y: 0.9 } });
    const next = changeSegmentKind(seg, 'expand');
    expect(next.origin).toEqual({ x: 0.2, y: 0.5 });
    expect(next.radius).toBeCloseTo(0.5);
    expect(next.target).toBeUndefined();
    expect(next.front).toBe('ring');
  });

  it('expand → travel turns the radius into the arrow length', () => {
    const seg = createMotionSegment('expand', { id: 'a', origin: { x: 0.8, y: 0.3 }, radius: 0.4 });
    const next = changeSegmentKind(seg, 'travel');
    expect(next.target!.x).toBeCloseTo(0.4);
    expect(next.target!.y).toBe(0.3);
    expect(next.radius).toBeUndefined();
    expect(next.front).toBe('band');
  });

  it('keeps a custom front and timing; adds pattern defaults', () => {
    const seg = createMotionSegment('travel', { id: 'a', front: 'spot', start: 0.2, end: 0.4 });
    const next = changeSegmentKind(seg, 'pattern');
    expect(next.front).toBe('spot');
    expect([next.start, next.end]).toEqual([0.2, 0.4]);
    expect(next.pattern).toEqual({ unit: 'fixture', order: 'drawn', fold: 2 });
    const e = setSegmentKind(withSegments(seg), 'a', 'rotate');
    expect(e.motion.items[0]!.kind).toBe('rotate');
  });
});

describe('setLayerLength', () => {
  it('changes only the timing; positions are relative', () => {
    const e = withSegments(createMotionSegment('travel', { id: 'a', start: 0.25, end: 0.5 }));
    const longer = setLayerLength(e, 'motion', 16);
    expect(longer.motion.timing.speed.beatValue).toBe(16);
    expect(longer.motion.items).toEqual(e.motion.items);
    e.texture.timing.speed.mode = 'time';
    expect(setLayerLength(e, 'texture', 3000).texture.timing.speed.timeMs).toBe(3000);
    expect(setLayerLength(e, 'motion', 0)).toBe(e);
  });
});

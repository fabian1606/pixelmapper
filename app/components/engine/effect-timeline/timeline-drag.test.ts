// @vitest-environment node
/**
 * Drag math of the effect timeline (rules 23–27): move and resize of motion
 * segments and textures, gapless step boundaries, snapping to element edges
 * with a guide, locking onto the ruler grid, snapping off, rows on move.
 */
import { describe, expect, it } from 'vitest';
import type { ChannelChaserConfig, SpeedConfig } from '~/utils/engine/types';
import { createEffect, createMotionSegment, createTexture } from '~/utils/effects/defaults';
import { computeTimelineLayout, originalPasses, snapTargets, timelineLayer } from '~/utils/effects/timeline-layout';
import type { TimelineLayout } from '~/utils/effects/timeline-layout';
import { chaserStepLengths } from '~/utils/effects/timing';
import type { Effect, EffectLayer } from '~/utils/effects/types';
import { computeDrag, dragSnapTargets } from './timeline-drag';
import type { DragStart, DragTarget } from './timeline-drag';

/** Beat speed of `beatValue`. */
function beats(beatValue: number): SpeedConfig {
  return { mode: 'beat', timeMs: 500, beatValue, beatOffset: 0 };
}

/** Playing chaser with `count` steps of `len` beats. */
function chaser(count: number, len: number): ChannelChaserConfig {
  return {
    stepValues: Array.from({ length: count }, (_, i) => i * 10),
    stepsCount: count,
    activeEditStep: 0,
    isPlaying: true,
    stepDuration: beats(len),
    fadeDuration: { mode: 'beat', timeMs: 0, beatValue: 0, beatOffset: 0 },
    playback: 'loop',
    cycle: 0,
  };
}

/** 8-beat effect: travel 0–0.5, expand 0.5–1 (row 0), noise 0.25–0.5. */
function sample(): Effect {
  const e = createEffect('color', 'motion', [1], 'e1');
  e.motion.timing.speed = beats(8);
  e.texture.timing.speed = beats(8);
  e.motion.items = [
    createMotionSegment('travel', { id: 'a', start: 0, end: 0.5, row: 0 }),
    createMotionSegment('expand', { id: 'b', start: 0.5, end: 1, row: 0 }),
  ];
  e.texture.items = [createTexture('noise', { id: 't', start: 0.25, end: 0.5, row: 0 })];
  return e;
}

/** Drag start on the original pass of `layer`. */
function startOf(target: DragTarget, layer: EffectLayer, effect: Effect, steps: ChannelChaserConfig | null, axis0: number): { start: DragStart; layout: TimelineLayout } {
  const layout = computeTimelineLayout({ effect, steps, activeLayer: layer, bpm: 120 });
  const pass = originalPasses(timelineLayer(layout, layer))[0]!;
  return { start: { target, layout, pass, axis0, effect, steps }, layout };
}

describe('moving and resizing motion/texture (rule 23)', () => {
  it('moves a texture by the pointer delta when snapping is off', () => {
    const effect = sample();
    const target: DragTarget = { kind: 'move', layer: 'texture', id: 't' };
    const { start, layout } = startOf(target, 'texture', effect, null, 2);
    const targets = dragSnapTargets(snapTargets(layout), target);
    const r = computeDrag(start, { axis: 3.03, snap: false, grid: 0, threshold: 0.2 }, targets);
    const t = r.edit!(effect).texture.items[0]!;
    expect(t.start).toBeCloseTo((2 + 1.03) / 8, 6);
    expect(t.end - t.start).toBeCloseTo(0.25, 9);
    expect(r.guide).toBeNull();
  });

  it('snaps a moved edge to another element edge and reports the guide (rule 27)', () => {
    const effect = sample();
    const target: DragTarget = { kind: 'move', layer: 'texture', id: 't' };
    const { start, layout } = startOf(target, 'texture', effect, null, 2);
    const targets = dragSnapTargets(snapTargets(layout), target);
    // Texture 2..4 beats moved by +0.1 → end 4.1 snaps to the travel end at 4.
    const r = computeDrag(start, { axis: 2.1, snap: true, threshold: 0.2, grid: 0 }, targets);
    const t = r.edit!(effect).texture.items[0]!;
    expect(t.end).toBeCloseTo(0.5, 9);
    expect(r.guide).toBeCloseTo(4, 9);
  });

  it('grid snapping alone shows no guide', () => {
    const effect = sample();
    const target: DragTarget = { kind: 'edge', layer: 'texture', id: 't', edge: 'end' };
    const { start, layout } = startOf(target, 'texture', effect, null, 4);
    const targets = dragSnapTargets(snapTargets(layout), target);
    // End 4 → 5.02: nearest element edge is far, the beat grid snaps to 5.
    const r = computeDrag(start, { axis: 5.02, snap: true, threshold: 0.05, grid: 1 }, targets);
    expect(r.edit!(effect).texture.items[0]!.end).toBeCloseTo(5 / 8, 9);
    expect(r.guide).toBeNull();
  });

  it('locks onto the grid even far from a grid line (DAW-style)', () => {
    const effect = sample();
    const target: DragTarget = { kind: 'move', layer: 'texture', id: 't' };
    const { start, layout } = startOf(target, 'texture', effect, null, 2);
    const targets = dragSnapTargets(snapTargets(layout, { grid: false }), target);
    // Start 2 moved by +1.4 with a 1-beat grid → start lands on 3 (not 3.4).
    const r = computeDrag(start, { axis: 3.4, snap: true, threshold: 0.05, grid: 1 }, targets);
    const t = r.edit!(effect).texture.items[0]!;
    expect(t.start).toBeCloseTo(3 / 8, 9);
    expect(t.end - t.start).toBeCloseTo(0.25, 9);
  });

  it('a shared motion boundary moves both neighbours (rule 24)', () => {
    const effect = sample();
    const target: DragTarget = { kind: 'edge', layer: 'motion', id: 'a', edge: 'end' };
    const { start, layout } = startOf(target, 'motion', effect, null, 4);
    const targets = dragSnapTargets(snapTargets(layout), target);
    const r = computeDrag(start, { axis: 5, snap: false, grid: 0, threshold: 0.2 }, targets);
    const [a, b] = r.edit!(effect).motion.items;
    expect(a!.end).toBeCloseTo(5 / 8, 9);
    expect(b!.start).toBeCloseTo(5 / 8, 9);
  });

  it('dropping onto an occupied row puts the segment into its own row (rule 24)', () => {
    const effect = sample();
    const target: DragTarget = { kind: 'move', layer: 'motion', id: 'b' };
    const { start, layout } = startOf(target, 'motion', effect, null, 6);
    const targets = dragSnapTargets(snapTargets(layout), target);
    // Drag expand onto the travel (row 0 occupied) → new row; row count 2.
    const r = computeDrag(start, { axis: 4, snap: false, grid: 0, threshold: 0.2, row: 0 }, targets);
    const b = r.edit!(effect).motion.items.find(s => s.id === 'b')!;
    expect(b.start).toBeCloseTo(0.25, 9);
    expect(b.row).toBe(1);
  });

  it('never mutates the drag-start effect', () => {
    const effect = sample();
    const before = JSON.stringify(effect);
    const target: DragTarget = { kind: 'move', layer: 'motion', id: 'a' };
    const { start, layout } = startOf(target, 'motion', effect, null, 1);
    computeDrag(start, { axis: 3, snap: true, threshold: 0.2, grid: 1 }, dragSnapTargets(snapTargets(layout), target));
    expect(JSON.stringify(effect)).toBe(before);
  });
});

describe('steps (rule 25, D6)', () => {
  it('a boundary drag keeps the section length (gapless)', () => {
    const effect = sample();
    const steps = chaser(2, 2);
    const target: DragTarget = { kind: 'step-boundary', boundary: 1 };
    const { start, layout } = startOf(target, 'steps', effect, steps, 2);
    const targets = dragSnapTargets(snapTargets(layout), target);
    const r = computeDrag(start, { axis: 3, snap: false, grid: 0, threshold: 0.2 }, targets);
    const patched = { ...steps, ...r.stepPatch!(steps) };
    expect(chaserStepLengths(patched)).toEqual([3, 1]);
  });

  it('dragging the last step end changes only that step', () => {
    const effect = createEffect('color', 'motion', [1], 'e1');
    const steps = chaser(2, 2);
    const target: DragTarget = { kind: 'step-end', index: 1 };
    const { start, layout } = startOf(target, 'steps', effect, steps, 4);
    const r = computeDrag(start, { axis: 5, snap: false, grid: 0, threshold: 0.2 }, dragSnapTargets(snapTargets(layout), target));
    const patched = { ...steps, ...r.stepPatch!(steps) };
    expect(chaserStepLengths(patched)).toEqual([2, 3]);
  });

  it('steps drags ignore the moving steps edges as snap targets', () => {
    const effect = createEffect('color', 'motion', [1], 'e1');
    const steps = chaser(2, 2);
    const layout = computeTimelineLayout({ effect, steps, activeLayer: 'steps', bpm: 120 });
    const targets = dragSnapTargets(snapTargets(layout), { kind: 'step-boundary', boundary: 1 });
    expect(targets.every(t => t.layer !== 'steps')).toBe(true);
  });
});

/**
 * JSON merge patch over layer content (layer variants): round trips, small
 * patches that share the base's items, per-id / per-category arrays.
 */
import { describe, expect, it } from 'vitest';
import { createEffect, createMotionSegment } from '~/utils/effects/defaults';
import { applyMergePatch, createMergePatch, jsonEqual } from './content-patch';
import { chaser } from './test-helpers';
import type { LayerContent } from './types';

/** Motion content with two segments on color and one on dimmer. */
function sweep(): LayerContent {
  const color = createEffect('color', 'motion', [], 'c');
  color.motion.items = [
    createMotionSegment('travel', { id: 'm0', origin: { x: 0, y: 0.5 }, target: { x: 1, y: 0.5 } }),
    createMotionSegment('expand', { id: 'm1', start: 0.5 }),
  ];
  const dim = createEffect('intensity', 'motion', [], 'd');
  dim.motion.items = [createMotionSegment('travel', { id: 'm0' })];
  return { layer: 'motion', parts: [{ category: 'color', effect: color }, { category: 'dimmer', effect: dim }] };
}

/** Deep copy. */
const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

describe('createMergePatch / applyMergePatch', () => {
  it('round-trips and returns undefined for equal content', () => {
    const base = sweep();
    expect(createMergePatch(base, copy(base))).toBeUndefined();
    const next = copy(base);
    if (next.layer === 'steps') throw new Error('unreachable');
    next.parts[0]!.effect.motion.items[1]!.envelope = { ...next.parts[0]!.effect.motion.items[1]!.envelope, attack: 0.4 } as never;
    next.parts[1]!.effect.motion.items[0]!.strength = 0.25;
    const patch = createMergePatch(base, next);
    expect(jsonEqual(applyMergePatch(base, patch), next)).toBe(true);
  });

  it('patches one segment by id and one part by category, sharing every untouched item', () => {
    const base = sweep();
    const next = copy(base);
    if (next.layer === 'steps' || base.layer === 'steps') throw new Error('unreachable');
    next.parts[0]!.effect.motion.items[1]!.strength = 0.5;
    const patch = createMergePatch(base, next);
    // Small: only the changed field, addressed by category and segment id.
    expect(patch).toEqual({
      parts: { $key: 'category', $byId: { color: { effect: { motion: { items: { $byId: { m1: { strength: 0.5 } } } } } } } },
    });
    const out = applyMergePatch(base, patch) as LayerContent;
    if (out.layer === 'steps') throw new Error('unreachable');
    // The base's other segment and the other part are the same objects.
    expect(out.parts[0]!.effect.motion.items[0]).toBe(base.parts[0]!.effect.motion.items[0]);
    expect(out.parts[1]).toBe(base.parts[1]);
  });

  it('keeps a variant change while the base changes other segments (base edits propagate)', () => {
    const base = sweep();
    const variant = copy(base);
    if (variant.layer === 'steps') throw new Error('unreachable');
    variant.parts[0]!.effect.motion.items[0]!.strength = 0.1;
    const patch = createMergePatch(base, variant);
    // The base reshapes its other segment and its timing afterwards.
    const edited = copy(base);
    if (edited.layer === 'steps') throw new Error('unreachable');
    edited.parts[0]!.effect.motion.items[1]!.start = 0.7;
    edited.parts[0]!.effect.motion.items[0]!.target = { x: 0.8, y: 0.2 };
    const out = applyMergePatch(edited, patch) as LayerContent;
    if (out.layer === 'steps') throw new Error('unreachable');
    expect(out.parts[0]!.effect.motion.items[0]!.strength).toBe(0.1);
    expect(out.parts[0]!.effect.motion.items[0]!.target).toEqual({ x: 0.8, y: 0.2 });
    expect(out.parts[0]!.effect.motion.items[1]!.start).toBe(0.7);
  });

  it('records added, removed and reordered elements with $new / $order', () => {
    const base = sweep();
    const next = copy(base);
    if (next.layer === 'steps') throw new Error('unreachable');
    const items = next.parts[0]!.effect.motion.items;
    next.parts[0]!.effect.motion.items = [items[1]!, createMotionSegment('rotate', { id: 'm9' })];
    const out = applyMergePatch(base, createMergePatch(base, next)) as LayerContent;
    if (out.layer === 'steps') throw new Error('unreachable');
    expect(out.parts[0]!.effect.motion.items.map(s => s.id)).toEqual(['m1', 'm9']);
  });

  it('replaces arrays without ids (step values, step lengths) and deletes removed keys with null', () => {
    const { stepValues: _s, ...timing } = chaser([0, 0]);
    const base: LayerContent = { layer: 'steps', parts: [{ category: 'color', values: { steps: [{ RED: 255 }, { BLUE: 255 }], chaser: { ...timing, stepLengths: [1, 1] } as never } }] };
    const next = copy(base);
    if (next.layer !== 'steps') throw new Error('unreachable');
    (next.parts[0]!.values.chaser as { stepLengths?: number[] }).stepLengths = [1, 3];
    next.parts[0]!.values.chaser.stepDuration = { ...next.parts[0]!.values.chaser.stepDuration, beatValue: 0.5 };
    const patch = createMergePatch(base, next);
    expect(patch).toEqual({ parts: { $key: 'category', $byId: { color: { values: { chaser: { stepLengths: [1, 3], stepDuration: { beatValue: 0.5 } } } } } } });
    const out = applyMergePatch(base, patch) as LayerContent;
    if (out.layer !== 'steps' || base.layer !== 'steps') throw new Error('unreachable');
    // Step values are untouched and shared.
    expect(out.parts[0]!.values.steps).toBe(base.parts[0]!.values.steps);
    const without = copy(base);
    if (without.layer !== 'steps') throw new Error('unreachable');
    delete (without.parts[0]!.values.chaser as { stepLengths?: number[] }).stepLengths;
    const p2 = createMergePatch(base, without);
    expect(p2).toEqual({ parts: { $key: 'category', $byId: { color: { values: { chaser: { stepLengths: null } } } } } });
    expect(jsonEqual(applyMergePatch(base, p2), without)).toBe(true);
  });
});

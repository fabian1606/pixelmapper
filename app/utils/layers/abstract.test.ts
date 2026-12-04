/**
 * Programmer rows → layer content (plan §4.2): uniform values (L7),
 * values-differ / empty, gradients and motion in frame coordinates.
 */
import { describe, expect, it } from 'vitest';
import { createEffect, createMotionSegment, createTexture } from '~/utils/effects/defaults';
import type { Effect } from '~/utils/effects/types';
import type { PresetCategory } from '~/utils/engine/preset-types';
import { abstractLayer } from './abstract';
import { chaser, fixture } from './test-helpers';

/** Channel row with RED/GREEN snapshots for fixtures with channels [RED, GREEN, DIMMER]. */
function colorRow(fixtureIds: (string | number)[], red: number[], green: number[]): PresetCategory {
  return {
    type: 'color',
    label: '',
    fixtureIds,
    channels: [
      { channelIndex: 0, channelType: 'RED', stepValues: red, chaserConfig: chaser(red) },
      { channelIndex: 1, channelType: 'GREEN', stepValues: green, chaserConfig: chaser(green) },
    ],
  };
}

/** Effect row as `extractCategories` emits it. */
function effectRow(effect: Effect, fixtureIds: (string | number)[]): PresetCategory {
  return { type: 'color', label: '', fixtureIds, channels: [], effect: { ...effect, fixtureIds: [] } };
}

const rgbd = (id: number, x: number, y = 0.5) => fixture(id, x, y, ['RED', 'GREEN', 'DIMMER']);

describe('abstractLayer · values', () => {
  it('reads one value set per step and type plus the shared timing', () => {
    const fixtures = [rgbd(1, 0.1), rgbd(2, 0.5)];
    const res = abstractLayer({ layer: 'steps', category: 'color', rows: [colorRow([1, 2], [255, 0], [0, 255])], fixtures });
    expect(res.ok).toBe(true);
    if (!res.ok || res.content.layer !== 'steps') return;
    expect(res.content.parts[0]!.values.steps).toEqual([{ RED: 255, GREEN: 0 }, { RED: 0, GREEN: 255 }]);
    expect(res.content.parts[0]!.values.chaser.stepsCount).toBe(2);
    expect(res.content.parts[0]!.values.chaser.isPlaying).toBe(true);
    expect(res.fixtureIds).toEqual([1, 2]);
    expect(res.suggestedName).toBe('Red/Green');
  });

  it('refuses values that differ between fixtures', () => {
    const fixtures = [rgbd(1, 0.1), rgbd(2, 0.5)];
    const rows = [colorRow([1], [255], [0]), colorRow([2], [0], [0])];
    expect(abstractLayer({ layer: 'steps', category: 'color', rows, fixtures })).toEqual({ ok: false, reason: 'values-differ', category: 'color' });
  });

  it('refuses channels of one type that disagree on timing', () => {
    const fixtures = [rgbd(1, 0.1), rgbd(2, 0.5)];
    const a = colorRow([1], [255, 0], [0, 0]);
    const b = colorRow([2], [255, 0], [0, 0]);
    b.channels[0]!.chaserConfig!.stepDuration.beatValue = 2;
    expect(abstractLayer({ layer: 'steps', category: 'color', rows: [a, b], fixtures })).toEqual({ ok: false, reason: 'values-differ', category: 'color' });
  });

  it('expands one-step channels over the steps (static fits any timing)', () => {
    const fixtures = [rgbd(1, 0.1)];
    const res = abstractLayer({ layer: 'steps', category: 'color', rows: [colorRow([1], [255, 0], [128])], fixtures });
    expect(res.ok && res.content.layer === 'steps' && res.content.parts[0]!.values.steps).toEqual([{ RED: 255, GREEN: 128 }, { RED: 0, GREEN: 128 }]);
  });

  it('fills channels a diff row leaves out from the live fixture', () => {
    const fixtures = [fixture(1, 0, 0, [{ type: 'RED', values: [10] }, { type: 'GREEN', values: [200] }])];
    const row: PresetCategory = { type: 'color', label: '', fixtureIds: [1], channels: [{ channelIndex: 0, channelType: 'RED', stepValues: [255] }] };
    const res = abstractLayer({ layer: 'steps', category: 'color', rows: [row], fixtures });
    expect(res.ok && res.content.layer === 'steps' && res.content.parts[0]!.values.steps).toEqual([{ RED: 255, GREEN: 200 }]);
  });

  it('is empty without rows of the category', () => {
    const fixtures = [rgbd(1, 0.1)];
    expect(abstractLayer({ layer: 'steps', category: 'dimmer', rows: [colorRow([1], [255], [0])], fixtures })).toEqual({ ok: false, reason: 'empty' });
    expect(abstractLayer({ layer: 'motion', category: 'color', rows: [colorRow([1], [255], [0])], fixtures })).toEqual({ ok: false, reason: 'empty' });
  });

  it('stores gradients in frame coordinates and ignores the values they bake', () => {
    const fixtures = [rgbd(1, 0.2), rgbd(2, 0.6)];
    const g = createEffect('color', 'steps', [], 'g');
    g.gradients = [{ stepIndex: 0, from: { x: 0.2, y: 0.5 }, to: { x: 0.6, y: 0.5 }, fixtureIds: [1, 2], stops: [{ pos: 0, values: { RED: 255 } }, { pos: 1, values: { RED: 0 } }] }];
    // Baked values differ per fixture on RED (step 0); GREEN agrees.
    const rows = [colorRow([1], [255], [7]), colorRow([2], [0], [7]), effectRow(g, [1, 2])];
    const res = abstractLayer({ layer: 'steps', category: 'color', rows, fixtures });
    expect(res.ok).toBe(true);
    if (!res.ok || res.content.layer !== 'steps') return;
    const out = res.content.parts[0]!.values.gradients!;
    expect(out).toHaveLength(1);
    expect(out[0]).not.toHaveProperty('fixtureIds');
    expect(out[0]!.from.x).toBeCloseTo(0);
    expect(out[0]!.to.x).toBeCloseTo(1);
    expect(res.content.parts[0]!.values.steps[0]!.GREEN).toBe(7);
  });
});

describe('abstractLayer · motion / texture', () => {
  it('converts to frame coordinates, clears targets and drops ranks', () => {
    const fixtures = [rgbd(1, 0.2, 0.2), rgbd(2, 0.6, 0.4)];
    const e = createEffect('color', 'motion', [1, 2], 'e1');
    e.motion.items = [createMotionSegment('pattern', {
      origin: { x: 0.4, y: 0.3 },
      pattern: { unit: 'fixture', order: 'drawn', fold: 2, ranks: { 1: 1, 2: 0 } },
    })];
    const res = abstractLayer({ layer: 'motion', category: 'color', rows: [effectRow(e, [1, 2])], fixtures });
    expect(res.ok).toBe(true);
    if (!res.ok || res.content.layer === 'steps') return;
    const seg = res.content.parts[0]!.effect.motion.items[0]!;
    expect(seg.origin.x).toBeCloseTo(0.5);
    expect(seg.origin.y).toBeCloseTo(0.5);
    expect(seg.pattern!.ranks).toBeUndefined();
    expect(res.content.parts[0]!.effect.fixtureIds).toEqual([]);
    expect(res.fixtureIds).toEqual([1, 2]);
    expect(res.suggestedName).toBe('Pattern');
    // The source effect is untouched.
    expect(e.motion.items[0]!.pattern!.ranks).toEqual({ 1: 1, 2: 0 });
  });

  it('refuses several effects in one slot', () => {
    const fixtures = [rgbd(1, 0.2), rgbd(2, 0.6)];
    const a = createEffect('color', 'texture', [1], 'a');
    const b = createEffect('color', 'texture', [2], 'b');
    a.texture.items = [createTexture('sparkle')];
    b.texture.items = a.texture.items;
    const rows = [effectRow(a, [1]), effectRow(b, [2])];
    expect(abstractLayer({ layer: 'texture', category: 'color', rows, fixtures })).toEqual({ ok: false, reason: 'values-differ', category: 'color' });
  });
});

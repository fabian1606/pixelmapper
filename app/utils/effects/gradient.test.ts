/**
 * Step gradients (Phase 5): creation from the step colors, line moves that
 * keep the stops, stop edits, make solid / auto-solid, step shifts, baking
 * per head and the engine-store bake entry point.
 */
import { describe, expect, it } from 'vitest';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { ChannelChaserConfig } from '~/utils/engine/types';
import { WORLD_HEIGHT, WORLD_WIDTH } from '~/utils/engine/constants';
import { createEffect } from './defaults';
import {
  addGradientStop, createStepGradient, deleteGradientStop, dragStepGradient, getStepGradient, gradientCss,
  interpolateStops, makeSolid, moveGradientStop, setGradientStopValues, shiftGradientSteps, stepStopValues,
  writeStepValues,
} from './gradient';
import { applyEffectGradients, bakeGradient, gradientChannels, gradientT } from './gradient-bake';
import type { Effect, StepGradient } from './types';

// ── Helpers ──────────────────────────────────────────────────────────────────

/** A chaser over `values` (one per step). */
function chaser(values: number[]): ChannelChaserConfig {
  return {
    stepValues: [...values], stepsCount: values.length, activeEditStep: 0, isPlaying: values.length > 1,
    stepDuration: { mode: 'beat', timeMs: 500, beatValue: 1, beatOffset: 0 },
    fadeDuration: { mode: 'beat', timeMs: 500, beatValue: 0, beatOffset: 0 },
  };
}

/** An RGB fixture at x (y = 0.5) with per-step colors `[r, g, b][]`. */
function rgb(id: string, x: number, steps: [number, number, number][]): Fixture {
  const ch = (type: string, i: number) => ({ type, addressOffset: i, chaserConfig: chaser(steps.map(s => s[i]!)) });
  return {
    id, startAddress: 1, beams: [], fixturePosition: { x, y: 0.5 }, rotation: 0, fixtureSize: { x: 1, y: 1 },
    channels: [ch('RED', 0), ch('GREEN', 1), ch('BLUE', 2)],
  } as unknown as Fixture;
}

/** Step `i` of a channel type of a fixture. */
function value(f: Fixture, type: string, i: number): number {
  return f.channels.find(c => c.type === type)!.chaserConfig.stepValues[i]!;
}

const RED: [number, number, number] = [255, 0, 0];
const BLUE: [number, number, number] = [0, 0, 255];

/** Three fixtures (x 0, 0.5, 1) with steps red, blue. */
function rig(): Fixture[] {
  return [rgb('a', 0, [RED, BLUE]), rgb('b', 0.5, [RED, BLUE]), rgb('c', 1, [RED, BLUE])];
}

const line = { from: { x: 0, y: 0.5 }, to: { x: 1, y: 0.5 } };

/** A two-stop gradient on step 0 over a, b, c. */
function redToBlue(): StepGradient {
  return {
    stepIndex: 0, ...line, fixtureIds: ['a', 'b', 'c'],
    stops: [{ pos: 0, values: { RED: 255, GREEN: 0, BLUE: 0 } }, { pos: 1, values: { RED: 0, GREEN: 0, BLUE: 255 } }],
  };
}

/** Color effect over a, b, c. */
function colorEffect(): Effect {
  return createEffect('color', 'steps', ['a', 'b', 'c'], 'fx');
}

// ── Creation ─────────────────────────────────────────────────────────────────

describe('createStepGradient', () => {
  it('runs from the step color to the next step color', () => {
    const fixtures = rig();
    expect(stepStopValues(fixtures, ['a'], 'color', 1)).toEqual({ RED: 0, GREEN: 0, BLUE: 255 });
    const g = createStepGradient(colorEffect(), { stepIndex: 0, ...line, fixtureIds: ['a', 'b'], fixtures });
    expect(g.stops).toEqual([{ pos: 0, values: { RED: 255, GREEN: 0, BLUE: 0 } }, { pos: 1, values: { RED: 0, GREEN: 0, BLUE: 255 } }]);
    expect(g.fixtureIds).toEqual(['a', 'b']);
    // The last step wraps to the first.
    expect(createStepGradient(colorEffect(), { stepIndex: 1, ...line, fixtureIds: ['a'], fixtures }).stops[1]!.values.RED).toBe(255);
  });

  it('ends in white with one step', () => {
    const fixtures = [rgb('a', 0, [RED])];
    const g = createStepGradient(colorEffect(), { stepIndex: 0, ...line, fixtureIds: ['a'], fixtures });
    expect(g.stops[1]!.values).toEqual({ RED: 255, GREEN: 255, BLUE: 255 });
  });

  it('re-dragging moves only the line', () => {
    const fixtures = rig();
    const e1 = dragStepGradient(colorEffect(), { stepIndex: 0, ...line, fixtureIds: ['a', 'b', 'c'], fixtures });
    const edited = { ...e1, gradients: [setGradientStopValues(getStepGradient(e1, 0)!, 0, { GREEN: 99 })] };
    const e2 = dragStepGradient(edited, { stepIndex: 0, from: { x: 1, y: 0 }, to: { x: 0, y: 0 }, fixtureIds: ['a'], fixtures });
    const g = getStepGradient(e2, 0)!;
    expect(g.from).toEqual({ x: 1, y: 0 });
    expect(g.stops[0]!.values.GREEN).toBe(99);
    expect(g.fixtureIds).toEqual(['a', 'b', 'c']);
    expect(e2.gradients).toHaveLength(1);
  });
});

// ── Stops ────────────────────────────────────────────────────────────────────

describe('stops', () => {
  it('interpolates per type, constant beyond the ends, stepped wheels', () => {
    const stops = [{ pos: 0.2, values: { RED: 0, COLOR_WHEEL: 10 } }, { pos: 0.8, values: { RED: 200, COLOR_WHEEL: 100 } }];
    expect(interpolateStops(stops, 0)).toEqual({ RED: 0, COLOR_WHEEL: 10 });
    expect(interpolateStops(stops, 0.5).RED).toBeCloseTo(100);
    expect(interpolateStops(stops, 0.5).COLOR_WHEEL).toBe(10);
    expect(interpolateStops(stops, 0.6).COLOR_WHEEL).toBe(100);
    expect(interpolateStops(stops, 1).RED).toBe(200);
  });

  it('adds a stop with the blended color and keeps it selected when moved', () => {
    const { gradient, index } = addGradientStop(redToBlue(), 0.5);
    expect(index).toBe(1);
    expect(gradient.stops[1]!.values).toEqual({ RED: 127.5, GREEN: 0, BLUE: 127.5 });
    const moved = moveGradientStop(gradient, 0, 0.9);
    expect(moved.index).toBe(1);
    expect(moved.gradient.stops.map(s => s.pos)).toEqual([0.5, 0.9, 1]);
  });

  it('auto-solid when one stop is left; make solid keeps the selected stop', () => {
    const effect = { ...colorEffect(), gradients: [redToBlue()] };
    const one = deleteGradientStop(effect, 0, 0);
    expect(one.effect.gradients).toBeUndefined();
    expect(one.solid).toEqual({ RED: 0, GREEN: 0, BLUE: 255 });
    const three = { ...effect, gradients: [addGradientStop(redToBlue(), 0.5).gradient] };
    expect(deleteGradientStop(three, 0, 1)).toMatchObject({ solid: null });
    const solid = makeSolid(effect, 0, 0);
    expect(solid.solid).toEqual({ RED: 255, GREEN: 0, BLUE: 0 });
    expect(getStepGradient(solid.effect, 0)).toBeUndefined();
    expect(makeSolid(colorEffect(), 0, 0).solid).toBeNull();
  });

  it('writes solid values into the step', () => {
    const fixtures = rig();
    writeStepValues(fixtures, ['a', 'b'], 'color', 1, { RED: 7, GREEN: 8 });
    expect([value(fixtures[0]!, 'RED', 1), value(fixtures[1]!, 'GREEN', 1), value(fixtures[0]!, 'BLUE', 1)]).toEqual([7, 8, 255]);
    expect(value(fixtures[2]!, 'RED', 1)).toBe(0);
  });

  it('follows inserted and deleted steps', () => {
    const effect = { ...colorEffect(), gradients: [redToBlue(), { ...redToBlue(), stepIndex: 2 }] };
    expect(shiftGradientSteps(effect, 1, 1).gradients!.map(g => g.stepIndex)).toEqual([0, 3]);
    expect(shiftGradientSteps(effect, 0, -1).gradients!.map(g => g.stepIndex)).toEqual([1]);
    expect(shiftGradientSteps({ ...effect, gradients: [redToBlue()] }, 0, -1).gradients).toBeUndefined();
  });

  it('renders a CSS gradient', () => {
    expect(gradientCss(redToBlue())).toBe('linear-gradient(90deg, rgb(255, 0, 0) 0%, rgb(0, 0, 255) 100%)');
  });
});

// ── Baking ───────────────────────────────────────────────────────────────────

describe('bakeGradient', () => {
  it('projects every fixture onto the line', () => {
    const fixtures = rig();
    expect(gradientT(line, { x: 0.25, y: 0.9 })).toBe(0.25);
    expect(gradientT(line, { x: 2, y: 0 })).toBe(1);
    const baked = bakeGradient(redToBlue(), gradientChannels(fixtures, ['a', 'b', 'c'], 'color'));
    const by = (id: string, type: string) => baked.find(b => b.channel.fixtureId === id && b.channel.type === type)!.value;
    expect([by('a', 'RED'), by('b', 'RED'), by('c', 'RED')]).toEqual([255, 128, 0]);
    expect([by('a', 'BLUE'), by('b', 'BLUE'), by('c', 'BLUE')]).toEqual([0, 128, 255]);
  });

  it('bakes heads at their own positions', () => {
    const f = rgb('a', 0.5, [RED]);
    const half = 18 / WORLD_WIDTH; // FIXTURE_RADIUS × 2 × localX 0.5 → world px / width
    (f as unknown as { beams: unknown[] }).beams = [
      { id: 'h0', localX: -0.5, localY: 0 },
      { id: 'h1', localX: 0.5, localY: 0 },
    ];
    f.channels = [
      { type: 'RED', addressOffset: 0, beamId: 'h0', chaserConfig: chaser([0]) },
      { type: 'RED', addressOffset: 1, beamId: 'h1', chaserConfig: chaser([0]) },
    ] as unknown as Fixture['channels'];
    const chans = gradientChannels([f], ['a'], 'color');
    expect(chans[0]!.position.x).toBeCloseTo(0.5 - half);
    expect(chans[1]!.position.x).toBeCloseTo(0.5 + half);
    expect(chans[0]!.position.y).toBeCloseTo(0.5 * WORLD_HEIGHT / WORLD_HEIGHT);
    const g: StepGradient = { ...redToBlue(), from: { x: 0.5 - half, y: 0.5 }, to: { x: 0.5 + half, y: 0.5 }, fixtureIds: ['a'] };
    expect(bakeGradient(g, chans).map(b => b.value)).toEqual([255, 0]);
  });
});

describe('applyEffectGradients', () => {
  it('writes the gradient step, re-bakes when fixtures move, skips foreign fixtures', () => {
    const fixtures = rig();
    const effect: Effect = { ...createEffect('color', 'steps', ['a', 'b'], 'fx'), gradients: [redToBlue()] };
    expect(applyEffectGradients([effect], fixtures)).toBe(true);
    expect([value(fixtures[0]!, 'RED', 0), value(fixtures[1]!, 'RED', 0)]).toEqual([255, 128]);
    expect(value(fixtures[2]!, 'RED', 0)).toBe(255); // c is not in the effect
    expect(value(fixtures[0]!, 'BLUE', 1)).toBe(255); // other steps untouched
    // Idempotent: nothing changes on a second pass.
    expect(applyEffectGradients([effect], fixtures)).toBe(false);
    // Moving a fixture re-bakes its value.
    fixtures[1]!.fixturePosition.x = 1;
    expect(applyEffectGradients([effect], fixtures)).toBe(true);
    expect(value(fixtures[1]!, 'RED', 0)).toBe(0);
  });

  it('ignores steps beyond the chaser', () => {
    const fixtures = [rgb('a', 0, [RED])];
    const effect: Effect = { ...createEffect('color', 'steps', ['a'], 'fx'), gradients: [{ ...redToBlue(), stepIndex: 3 }] };
    expect(applyEffectGradients([effect], fixtures)).toBe(false);
    expect(fixtures[0]!.channels[0]!.chaserConfig.stepValues).toEqual([255]);
  });
});

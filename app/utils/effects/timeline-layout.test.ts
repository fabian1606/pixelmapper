// @vitest-environment node
/**
 * Timeline layout (plan §4.4, design "Timing und Wiederholungen"): total
 * length, ghost copies, cut edges, pingpong mirroring, once-hold, offset,
 * mixed units, rows. The playhead/progress property test checks the layout
 * against the engine timing math (`timing.ts`).
 */
import { describe, expect, it } from 'vitest';
import type { ChannelChaserConfig, SpeedConfig } from '~/utils/engine/types';
import { createEffect, createMotionSegment, createTexture } from './defaults';
import { chaserStepPosition, effectCycle, layerProgress, speedUnit } from './timing';
import {
  axisPlayhead, axisToProgress, computeTimelineLayout, groupsInput, layerPasses, originalPasses,
  progressToAxis, projectSpan, timelineGroup, timelineLayer,
} from './timeline-layout';
import type { Effect, Playback } from './types';

/** Beat speed of `beatValue` with an offset. */
function beats(beatValue: number, beatOffset = 0): SpeedConfig {
  return { mode: 'beat', timeMs: 500, beatValue, beatOffset };
}

/** Time speed of `timeMs`. */
function ms(timeMs: number): SpeedConfig {
  return { mode: 'time', timeMs, beatValue: 1, beatOffset: 0 };
}

/** Playing chaser with `count` steps of `stepDuration`. */
function chaser(count: number, stepDuration: SpeedConfig, extra: Partial<ChannelChaserConfig> = {}): ChannelChaserConfig {
  return {
    stepValues: Array.from({ length: count }, (_, i) => i * 10),
    stepsCount: count,
    activeEditStep: 0,
    isPlaying: true,
    stepDuration,
    fadeDuration: { mode: 'beat', timeMs: 0, beatValue: 0, beatOffset: 0 },
    playback: 'loop',
    ...extra,
  };
}

/** Effect with one motion segment on a section of `motion`. */
function effectWith(motion: SpeedConfig, playback: Playback = 'loop'): Effect {
  const e = createEffect('color', 'motion', [1], 'e1');
  e.motion.timing = { speed: motion, playback };
  e.motion.items = [createMotionSegment('travel', { id: 'm1' })];
  return e;
}

describe('total length and repetitions', () => {
  it('4-beat steps show twice under an 8-beat motion (Phase 4 acceptance)', () => {
    const layout = computeTimelineLayout({ effect: effectWith(beats(8)), steps: chaser(2, beats(2)), activeLayer: 'motion', bpm: 120 });
    expect(layout.unit).toBe('beat');
    expect(layout.total).toBe(8);
    const steps = timelineLayer(layout, 'steps');
    expect(steps.passes.map(p => [p.start, p.end, p.ghost, p.cut])).toEqual([[0, 4, false, false], [4, 8, true, false]]);
    expect(steps.blocks.map(b => [b.id, b.start, b.end])).toEqual([['0', 0, 0.5], ['1', 0.5, 1]]);
  });

  it('cuts the last repetition at the total for uneven ratios', () => {
    const layout = computeTimelineLayout({ effect: effectWith(beats(8)), steps: chaser(3, beats(1)), activeLayer: 'motion', bpm: 120 });
    const passes = timelineLayer(layout, 'steps').passes;
    expect(passes.map(p => [p.start, p.end])).toEqual([[0, 3], [3, 6], [6, 8]]);
    expect(passes.map(p => p.cut)).toEqual([false, false, true]);
  });

  it('the longest layer sets the total, whichever it is', () => {
    const layout = computeTimelineLayout({ effect: effectWith(beats(4)), steps: chaser(4, beats(4)), activeLayer: 'motion', bpm: 120 });
    expect(layout.total).toBe(16);
    expect(timelineLayer(layout, 'motion').passes).toHaveLength(4);
  });

  it('mirrors odd pingpong passes', () => {
    const layout = computeTimelineLayout({ effect: effectWith(beats(8)), steps: chaser(2, beats(1), { playback: 'pingpong' }), activeLayer: 'steps', bpm: 120 });
    const passes = timelineLayer(layout, 'steps').passes;
    expect(passes.map(p => p.mirrored)).toEqual([false, true, false, true]);
    // Mirrored pass: progress 0 sits at its right edge.
    expect(progressToAxis(passes[1]!, 0)).toBe(4);
    expect(progressToAxis(passes[1]!, 1)).toBe(2);
  });

  it('once-hold: one pass, then a hold continuation up to the restart', () => {
    const layout = computeTimelineLayout({ effect: effectWith(beats(8)), steps: chaser(2, beats(1), { playback: 'once-hold' }), activeLayer: 'motion', bpm: 120 });
    const passes = timelineLayer(layout, 'steps').passes;
    expect(passes.map(p => [p.kind, p.start, p.end, p.ghost])).toEqual([['pass', 0, 2, false], ['hold', 2, 8, true]]);
  });

  it('falls back to the active layer length, then 8 beats, when nothing plays', () => {
    const empty = createEffect('color', 'motion', [1]);
    empty.motion.timing.speed = beats(12);
    expect(computeTimelineLayout({ effect: empty, steps: null, activeLayer: 'motion', bpm: 120 }).total).toBe(12);
    expect(computeTimelineLayout({ effect: createEffect('color', 'motion', [1]), steps: null, activeLayer: 'texture', bpm: 120 }).total).toBe(8);
  });
});

describe('offset', () => {
  it('shifts the layer left (phase advance) and wraps the original around the axis', () => {
    const layout = computeTimelineLayout({ effect: effectWith(beats(8, 1)), steps: chaser(2, beats(2)), activeLayer: 'motion', bpm: 120 });
    const motion = timelineLayer(layout, 'motion');
    const originals = originalPasses(motion);
    expect(originals.map(p => [p.start, p.end, p.clipStart, p.clipEnd])).toEqual([[0, 7, true, false], [7, 8, false, true]]);
    expect(motion.offsetGap).toEqual({ start: 0, end: 7 });
  });

  it('has no offset gap without an offset', () => {
    const layout = computeTimelineLayout({ effect: effectWith(beats(8)), steps: null, activeLayer: 'motion', bpm: 120 });
    expect(timelineLayer(layout, 'motion').offsetGap).toBeNull();
  });
});

describe('agrees with the engine timing', () => {
  const cases: { name: string; playback: Playback; stepCount: number; stepBeats: number; offset: number }[] = [
    { name: 'loop', playback: 'loop', stepCount: 3, stepBeats: 1, offset: 0 },
    { name: 'loop + offset', playback: 'loop', stepCount: 3, stepBeats: 1, offset: 1.25 },
    { name: 'pingpong + offset', playback: 'pingpong', stepCount: 2, stepBeats: 1.5, offset: 0.5 },
    { name: 'once-hold + offset', playback: 'once-hold', stepCount: 2, stepBeats: 1, offset: 3 },
  ];
  for (const c of cases) {
    it(`steps progress at the playhead (${c.name})`, () => {
      const effect = effectWith(beats(8));
      const steps = chaser(c.stepCount, beats(c.stepBeats, c.offset), { playback: c.playback });
      const layout = computeTimelineLayout({ effect, steps, activeLayer: 'motion', bpm: 120 });
      const layer = timelineLayer(layout, 'steps');
      const cycle = effectCycle(effect, steps, 'beat');
      const total = c.stepCount * c.stepBeats;
      for (let t = 0; t < 40; t += 0.37) {
        const x = axisPlayhead(layout, t, 0);
        // Exactly on a pass edge both neighbours are right; skip float ties.
        if (layer.passes.some(p => Math.abs(p.start - x) < 1e-6 || Math.abs(p.end - x) < 1e-6)) continue;
        const pass = layer.passes.find(p => x >= p.start - 1e-9 && x < p.end - 1e-9);
        expect(pass, `t=${t}`).toBeDefined();
        const engine = layerProgress({ speed: { ...beats(total, c.offset) }, playback: c.playback }, cycle, t, 0);
        const drawn = pass!.kind === 'hold' ? 1 : axisToProgress(pass!, x);
        expect(drawn).toBeCloseTo(engine, 6);
        // Same step index as the chaser math.
        if (pass!.kind === 'pass') {
          const pos = chaserStepPosition({ ...steps, cycle }, t, 0)!;
          const block = layer.blocks.find(b => drawn >= b.start - 1e-9 && drawn < b.end - 1e-9) ?? layer.blocks.at(-1)!;
          if (Math.abs(drawn - block.start) > 1e-6 && Math.abs(drawn - block.end) > 1e-6) expect(block.index).toBe(pos.index);
        }
      }
    });
  }
});

describe('mixed units', () => {
  it('draws the other unit at the current BPM without cut edges', () => {
    const effect = effectWith(ms(3000));
    const layout = computeTimelineLayout({ effect, steps: chaser(4, beats(2)), activeLayer: 'steps', bpm: 120 });
    expect(layout.unit).toBe('beat');
    expect(layout.total).toBe(8);
    const motion = timelineLayer(layout, 'motion');
    expect(motion.foreignUnit).toBe(true);
    expect(motion.factor).toBeCloseTo(1 / 500);
    expect(motion.passes.map(p => [p.start, p.end])).toEqual([[0, 6], [6, 8]]);
    expect(motion.passes.some(p => p.cut)).toBe(false);
    expect(motion.passes[1]!.clipEnd).toBe(true);
  });

  it('the axis follows the active tab: time unit when the active layer is in time mode', () => {
    const effect = effectWith(ms(3000));
    const layout = computeTimelineLayout({ effect, steps: chaser(4, beats(2)), activeLayer: 'motion', bpm: 120 });
    expect(layout.unit).toBe('time');
    expect(layout.total).toBe(3000);
    const steps = timelineLayer(layout, 'steps');
    expect(steps.foreignUnit).toBe(true);
    expect(steps.passes[0]!.end).toBe(3000);
    expect(steps.passes[0]!.clipEnd).toBe(true);
    expect(speedUnit(effect.motion.timing.speed)).toBe('time');
  });
});

describe('blocks and rows', () => {
  it('compacts empty rows away (rule 24)', () => {
    const effect = effectWith(beats(8));
    effect.motion.items = [
      createMotionSegment('travel', { id: 'a', start: 0, end: 0.5, row: 0 }),
      createMotionSegment('expand', { id: 'b', start: 0.2, end: 0.8, row: 3 }),
    ];
    effect.texture.items = [createTexture('noise', { id: 't', row: 2 })];
    const layout = computeTimelineLayout({ effect, steps: null, activeLayer: 'motion', bpm: 120 });
    const motion = timelineLayer(layout, 'motion');
    expect(motion.blocks.map(b => [b.id, b.row, b.kind])).toEqual([['a', 0, 'travel'], ['b', 1, 'expand']]);
    expect(motion.rowCount).toBe(2);
    expect(timelineLayer(layout, 'texture').blocks[0]!.row).toBe(0);
  });

  it('carries the view face of non-top elements to their blocks (face label)', () => {
    const effect = effectWith(beats(8));
    effect.motion.items = [
      createMotionSegment('pattern', { id: 'top', row: 0 }),
      createMotionSegment('travel', { id: 'front', row: 1, view: 'front' }),
    ];
    const layout = computeTimelineLayout({ effect, steps: null, activeLayer: 'motion', bpm: 120 });
    expect(timelineLayer(layout, 'motion').blocks.map(b => [b.id, b.view])).toEqual([['top', undefined], ['front', 'front']]);
  });

  it('uses stepLengths and the fade ramp width', () => {
    const steps = chaser(3, beats(1), { stepLengths: [1, 2, 1], fadeDuration: { mode: 'time', timeMs: 250, beatValue: 0, beatOffset: 0 } });
    const layout = computeTimelineLayout({ effect: effectWith(beats(8)), steps, activeLayer: 'steps', bpm: 120 });
    const blocks = timelineLayer(layout, 'steps').blocks;
    expect(blocks.map(b => [b.start, b.end])).toEqual([[0, 0.25], [0.25, 0.75], [0.75, 1]]);
    // 250 ms at 120 BPM = half a beat = 1/8 of the 4-beat section.
    expect(blocks[0]!.fade).toBeCloseTo(0.125);
  });

  it('a single fixed color has no steps content; the active group is still visible', () => {
    const layout = computeTimelineLayout({ effect: effectWith(beats(8)), steps: chaser(1, beats(1)), activeLayer: 'steps', bpm: 120 });
    const steps = timelineLayer(layout, 'steps');
    expect(steps.hasContent).toBe(false);
    expect(steps.visible).toBe(true);
    expect(timelineLayer(layout, 'texture').visible).toBe(false);
  });

  it('a single step stays visible on the other tabs', () => {
    const layout = computeTimelineLayout({ effect: effectWith(beats(8)), steps: chaser(1, beats(1)), activeLayer: 'motion', bpm: 120 });
    const steps = timelineLayer(layout, 'steps');
    expect(steps.hasContent).toBe(false);
    expect(steps.visible).toBe(true);
    expect(steps.blocks).toHaveLength(1);
  });

  it('a single step spans the whole axis once, without repetitions', () => {
    const layout = computeTimelineLayout({ effect: effectWith(beats(8)), steps: chaser(1, beats(1)), activeLayer: 'motion', bpm: 120 });
    const steps = timelineLayer(layout, 'steps');
    expect(steps.length).toBe(layout.total);
    expect(steps.passes.filter(p => p.kind === 'pass')).toHaveLength(1);
    expect(steps.passes.some(p => p.ghost)).toBe(false);
  });
});

describe('projection helpers', () => {
  it('projects a window into a cut pass and clips it', () => {
    const [, , last] = layerPasses(3, 8, 0, 'loop', 1, 8, false);
    expect(projectSpan(last!, 0, 1)).toEqual({ start: 6, end: 8 });
    expect(projectSpan(last!, 0.9, 1)).toBeNull();
  });

  it('returns nothing for zero lengths', () => {
    expect(layerPasses(0, 8, 0, 'loop', 1, 8, false)).toEqual([]);
  });
});

describe('groups (several effects of one layer)', () => {
  /** A motion effect with one segment and an own section length. */
  function motionGroup(id: string, len: number): Effect {
    const e = createEffect('color', 'motion', [id], id);
    e.motion.timing.speed = beats(len);
    e.motion.items = [createMotionSegment('travel', { id: `s-${id}` })];
    return e;
  }

  it('gives every effect its own group; the axis spans the longest one', () => {
    const a = motionGroup('a', 4);
    const b = motionGroup('b', 8);
    const layout = computeTimelineLayout({ groups: groupsInput({ motion: [a, b], texture: [] }), steps: null, activeLayer: 'motion', bpm: 120 });
    const motion = layout.layers.filter(l => l.layer === 'motion');
    expect(motion.map(l => [l.key, l.effectId, l.length])).toEqual([['motion:a', 'a', 4], ['motion:b', 'b', 8]]);
    expect(layout.total).toBe(8);
    // Each group repeats on its own effect's cycle: A twice across the axis.
    expect(motion[0]!.cycle).toBe(4);
    expect(motion[0]!.passes.filter(p => p.kind === 'pass')).toHaveLength(2);
    expect(timelineGroup(layout, 'motion:b')?.blocks.map(b => b.id)).toEqual(['s-b']);
  });

  it('shows a placeholder only for an empty layer on its tab', () => {
    const layout = computeTimelineLayout({ groups: groupsInput({ motion: [motionGroup('a', 4)], texture: [] }), steps: null, activeLayer: 'texture', bpm: 120 });
    const texture = layout.layers.filter(l => l.layer === 'texture');
    expect(texture.map(l => [l.key, l.effectId, l.visible])).toEqual([['texture:new', null, true]]);
  });
});

describe('all channels (further categories)', () => {
  it('adds the further categories as read-only groups on the shared axis', () => {
    const pos = createEffect('position', 'motion', [1], 'p');
    pos.motion.timing.speed = beats(16);
    pos.motion.items = [createMotionSegment('travel', { id: 's-p' })];
    const layout = computeTimelineLayout({
      category: 'color',
      effect: effectWith(beats(8)),
      steps: null,
      others: [{ category: 'position', steps: chaser(2, beats(4)), groups: groupsInput({ motion: [pos], texture: [] }) }],
      activeLayer: 'motion',
      bpm: 120,
    });
    const other = layout.layers.filter(l => !l.main);
    expect(other.filter(l => l.visible).map(l => l.key)).toEqual(['position/steps', 'position/motion:p']);
    expect(other.every(l => !l.active && l.category === 'position')).toBe(true);
    // The axis spans the longest section of all categories.
    expect(layout.total).toBe(16);
    expect(timelineGroup(layout, 'position/steps')?.chaser?.stepsCount).toBe(2);
    expect(timelineLayer(layout, 'steps').main).toBe(true);
  });
});

describe('category order', () => {
  it('keeps the categories in the given order; the edited one stays in place', () => {
    const layout = computeTimelineLayout({
      category: 'color',
      effect: effectWith(beats(8)),
      steps: chaser(2, beats(4)),
      others: [
        { category: 'intensity', steps: chaser(2, beats(4)), groups: { motion: [], texture: [] } },
        { category: 'position', steps: chaser(2, beats(4)), groups: { motion: [], texture: [] } },
      ],
      order: ['intensity', 'color', 'position'],
      activeLayer: 'steps',
      bpm: 120,
    });
    const steps = layout.layers.filter(l => l.layer === 'steps').map(l => l.key);
    expect(steps).toEqual(['intensity/steps', 'steps', 'position/steps']);
  });
});

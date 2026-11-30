/**
 * Golden scenarios of the effect editor's motion and texture layers (packet
 * 0x17 built from `Effect` models by `buildEffectsBin`): every motion kind,
 * front, envelope and easing, element blend modes, pattern units / orders /
 * folds / groups, the three textures with every anchor, side view faces,
 * stacked effects with own layer timings, masks and channel categories, and
 * tempo changes. 120 bpm; the default section is 2 beats (1000 ms).
 */
import type { Effect } from '~/utils/effects/types';
import type { Scenario, ScenarioGroup } from './scenario';
import { effectRig, FX, FX_ALL, fx, heightRig, seg, tex, timing } from './effect-builders';
import { around } from './scenarios-chasers';

/** `from, from + step, …, to`. */
export function every(from: number, to: number, step: number): number[] {
  const out: number[] = [];
  for (let t = from; t <= to; t += step) out.push(t);
  return out;
}

/** Recorded times of one 1 s section and its wrap, plus a later frame. */
const SECTION = [...every(0, 1000, 100), ...around(250, 500, 750, 1000), 1350, 2050];

/** A scenario on the effect rig. */
function onRig(name: string, description: string, effects: Effect[], extra: Partial<Scenario> = {}): Scenario {
  return { name, description, bpm: 120, state: { fixtures: effectRig(), effects }, record: SECTION, ...extra };
}

/** The effect scenarios. */
export function effectScenarios(): ScenarioGroup {
  const pars = [...FX.pars];
  return {
    group: 'effects',
    scenarios: [
      onRig('fx-travel-band', 'intensity travel band left → right on every fixture (16-bit dimmer included), default envelope, linear', [
        fx('travel', 'intensity', FX_ALL, { motion: [seg('travel')] }),
      ]),
      onRig('fx-travel-spot', 'color travel spot (width 0.15) diagonal, ease-in, repeat 2 with gap; a travel band without target end', [
        fx('spot', 'color', FX_ALL, {
          motion: [seg('travel', { origin: { x: 0.1, y: 0.1 }, target: { x: 0.9, y: 0.9 }, width: 0.15, easing: 'ease-in', envelope: { attack: 0.1, hold: 0.4, release: 0.3, gap: 0.2, repeat: 2 } })],
        }),
      ]),
      onRig('fx-expand', 'color expand: ring (radius 0.4, ease-out) in 0–0.5, band (radius 0.8, ease-in-out, strength 0.7) in 0.5–1', [
        fx('expand', 'color', FX_ALL, {
          motion: [
            seg('expand', { end: 0.5, origin: { x: 0.4, y: 0.5 }, radius: 0.4, easing: 'ease-out' }),
            seg('expand', { start: 0.5, origin: { x: 0.6, y: 0.4 }, radius: 0.8, front: 'band', easing: 'ease-in-out', strength: 0.7 }),
          ],
        }),
      ]),
      onRig('fx-rotate', 'color rotate: band around the center in 0–0.5, orbiting spot (radius 0.3, width 0.2, repeat 2) in 0.5–1', [
        fx('rotate', 'color', FX_ALL, {
          motion: [
            seg('rotate', { end: 0.5, origin: { x: 0.5, y: 0.5 } }),
            seg('rotate', { start: 0.5, origin: { x: 0.45, y: 0.55 }, target: { x: 0.8, y: 0.55 }, radius: 0.3, width: 0.2, envelope: { attack: 0.2, hold: 0.2, release: 0.4, gap: 0.2, repeat: 2 } }),
          ],
        }),
      ]),
      onRig('fx-pattern-fixture', 'pattern by fixture: drawn order (main axis) every 2nd in 0–0.5, patch order one by one with a drawn line in 0.5–1, explicit Reassign ranks on a third effect', [
        fx('pat-fix', 'color', [FX.barH, FX.barV, ...pars, FX.rgbw], {
          motion: [
            seg('pattern', { end: 0.5 }),
            seg('pattern', { start: 0.5, pattern: { unit: 'fixture', order: 'patch', fold: 1 } }),
          ],
        }),
        fx('pat-ranks', 'intensity', [FX.dim16, FX.mh], {
          motion: [seg('pattern', { pattern: { unit: 'fixture', order: 'drawn', fold: 1, ranks: { [FX.mh]: 0, [FX.dim16]: 1 } } })],
        }),
      ]),
      onRig('fx-pattern-head', 'pattern by head: per bar (container) with a line inside the bar, pairs fold in 0–0.5; across the rig, halves fold in 0.5–1; every 3rd on the vertical bar', [
        fx('pat-head', 'color', [FX.barH, ...pars], {
          motion: [
            seg('pattern', { end: 0.5, pattern: { unit: 'head', repeat: 'container', order: 'drawn', fold: 'pairs', line: { from: { x: 0.2, y: 0.2 }, to: { x: 0.5, y: 0.2 } } } }),
            seg('pattern', { start: 0.5, pattern: { unit: 'head', order: 'drawn', fold: 'halves' } }),
          ],
        }),
        fx('pat-head-v', 'color', [FX.barV], {
          motion: [seg('pattern', { pattern: { unit: 'head', order: 'patch', fold: 3 }, envelope: { attack: 0, hold: 0.3, release: 0, gap: 0.7, repeat: 1 } })],
        }),
      ]),
      {
        ...onRig('fx-pattern-group', 'pattern by sidebar group one by one in 0–0.5; fixtures inside each group (container) every 4th in 0.5–1; random fold (seed 42, 2 lit) on a second effect', [
          fx('pat-group', 'color', [FX.barH, FX.barV, ...pars], {
            motion: [
              seg('pattern', { end: 0.5, pattern: { unit: 'group', order: 'drawn', fold: 1 } }),
              seg('pattern', { start: 0.5, pattern: { unit: 'fixture', repeat: 'container', order: 'patch', fold: 4 } }),
            ],
          }),
          fx('pat-random', 'intensity', [FX.barH, ...pars, FX.dim16], {
            motion: [seg('pattern', { pattern: { unit: 'head', order: 'drawn', fold: 'random', seed: 42, lit: 2 } })],
          }),
        ]),
        state: {
          fixtures: effectRig(),
          patternGroups: [{ fixtureIds: [FX.barH] }, { fixtureIds: [pars[0]!, pars[1]!] }, { fixtureIds: [pars[2]!, pars[3]!, FX.barV] }, { fixtureIds: [FX.dim16] }, { fixtureIds: [FX.mh] }, { fixtureIds: [FX.rgbw] }],
        },
      },
      onRig('fx-pattern-space', 'pattern by space cell: stripes, checker (cell 0.1), rings, diamonds, sectors (6) in five windows', [
        fx('pat-space', 'color', FX_ALL, {
          motion: [
            seg('pattern', { end: 0.2, pattern: { unit: 'space', shape: 'stripes', order: 'drawn', fold: 1, line: { from: { x: 0.1, y: 0.5 }, to: { x: 0.9, y: 0.5 } } } }),
            seg('pattern', { start: 0.2, end: 0.4, pattern: { unit: 'space', shape: 'checker', cell: 0.1, order: 'drawn', fold: 2 } }),
            seg('pattern', { start: 0.4, end: 0.6, pattern: { unit: 'space', shape: 'rings', order: 'drawn', fold: 1, line: { from: { x: 0.5, y: 0.5 }, to: { x: 0.9, y: 0.9 } } } }),
            seg('pattern', { start: 0.6, end: 0.8, pattern: { unit: 'space', shape: 'diamonds', order: 'drawn', fold: 'pairs' } }),
            seg('pattern', { start: 0.8, pattern: { unit: 'space', shape: 'sectors', sectors: 6, order: 'drawn', fold: 1, line: { from: { x: 0.5, y: 0.5 }, to: { x: 0.5, y: 0.1 } } } }),
          ],
        }),
      ]),
      onRig('fx-envelopes-easings', 'travel in four windows: linear attack-only, ease-in hold-only (strength 0.5), ease-out release + gap, ease-in-out repeat 3', [
        fx('env', 'color', FX_ALL, {
          motion: [
            seg('travel', { end: 0.25, envelope: { attack: 1, hold: 0, release: 0, gap: 0, repeat: 1 } }),
            seg('travel', { start: 0.25, end: 0.5, easing: 'ease-in', strength: 0.5, envelope: { attack: 0, hold: 1, release: 0, gap: 0, repeat: 1 } }),
            seg('travel', { start: 0.5, end: 0.75, easing: 'ease-out', envelope: { attack: 0, hold: 0.2, release: 0.5, gap: 0.3, repeat: 1 } }),
            seg('travel', { start: 0.75, easing: 'ease-in-out', envelope: { attack: 0.3, hold: 0.1, release: 0.3, gap: 0.3, repeat: 3 } }),
          ],
        }),
      ], { record: [...SECTION, ...around(125, 375, 625, 875)] }),
      onRig('fx-blend-motion', 'motion element blends across rows: add (default) under union (max), intersect (multiply), subtract, each on its own fixtures', [
        fx('blend-max', 'color', [FX.barH], { motion: [seg('travel', { row: 1 }), seg('expand', { row: 0, blend: 'max', radius: 0.3, origin: { x: 0.3, y: 0.2 } })] }),
        fx('blend-mul', 'color', [...pars, FX.rgbw], { motion: [seg('expand', { row: 1, radius: 0.6 }), seg('rotate', { row: 0, blend: 'multiply' })] }),
        fx('blend-sub', 'color', [FX.barV, FX.mh, FX.dim16], { motion: [seg('travel', { row: 1, origin: { x: 0.5, y: 0 }, target: { x: 0.5, y: 1 } }), seg('travel', { row: 0, blend: 'subtract', width: 0.1, strength: 0.8 })] }),
      ]),
      onRig('fx-texture-noise', 'noise texture: progress anchor (strength curve), front anchor (with motion in the same effect), space anchor (area), varied params', [
        fx('noise-progress', 'color', [FX.barH], { texture: [tex('noise', { strengthCurve: [{ pos: 0, value: 0.2 }, { pos: 0.5, value: 1 }, { pos: 1, value: 0.5 }] })] }),
        fx('noise-front', 'color', [...pars, FX.barV], { motion: [seg('travel')], texture: [tex('noise', { anchor: 'front', params: { frequency: 0.8, variation: 0.6, coherence: 0.5, sync: 0.3, hardness: 0.7, rate: 4 } })] }),
        fx('noise-space', 'intensity', [FX.dim16, FX.mh, FX.barH], { texture: [tex('noise', { anchor: 'space', area: { center: { x: 0.45, y: 0.3 }, size: { x: 0.3, y: 0.4 } }, params: { frequency: 0.2, hardness: 0 } })] }),
      ]),
      onRig('fx-texture-sparkle', 'sparkle texture: progress (density 0.6, decay 0.1), front (with motion), space anchor; texture window 0.2–0.9', [
        fx('sparkle-progress', 'color', [FX.barH], { texture: [tex('sparkle', { start: 0.2, end: 0.9, params: { density: 0.6, decay: 0.1 } })] }),
        fx('sparkle-front', 'color', [...pars, FX.barV], { motion: [seg('expand', { radius: 0.7 })], texture: [tex('sparkle', { anchor: 'front', params: { density: 0.9, decay: 0.8 } })] }),
        fx('sparkle-space', 'color', [FX.rgbw, FX.mh, FX.dim16], { texture: [tex('sparkle', { anchor: 'space', area: { center: { x: 0.5, y: 0.45 }, size: { x: 0.5, y: 0.2 } } })] }),
      ], { record: [...SECTION, ...every(1500, 2000, 31)] }),
      onRig('fx-texture-strobe', 'strobe texture: beat rate 1/4 flash 0.3, default rate with scatter (front anchor), time-mode layer at 10 Hz (space anchor)', [
        fx('strobe-beat', 'color', [FX.barH], { texture: [tex('strobe', { params: { rate: 0.25, flash: 0.3, scatter: 0 } })] }),
        fx('strobe-front', 'color', [...pars, FX.barV], { motion: [seg('rotate')], texture: [tex('strobe', { anchor: 'front', params: { flash: 0.5, scatter: 0.7 } })] }),
        fx('strobe-time', 'intensity', [FX.dim16, FX.mh, FX.barH], {
          textureTiming: timing({ mode: 'time', timeMs: 1200 }),
          texture: [tex('strobe', { anchor: 'space', area: { center: { x: 0.5, y: 0.4 }, size: { x: 0.6, y: 0.5 } }, params: { rate: 10, flash: 0.4, scatter: 0.2 } })],
        }),
      ], { record: [...SECTION, ...every(1500, 1625, 13)] }),
      onRig('fx-texture-blend', 'texture element blends across rows: noise multiply (bottom), sparkle brighten (max), strobe darken (min), noise override in 0.5–1 (top)', [
        fx('tex-blend', 'color', FX_ALL, {
          texture: [
            tex('noise', { row: 3 }),
            tex('sparkle', { row: 2, blend: 'max', params: { density: 0.7, decay: 0.5 } }),
            tex('strobe', { row: 1, blend: 'min', params: { rate: 0.5, flash: 0.6, scatter: 0.3 } }),
            tex('noise', { row: 0, start: 0.5, blend: 'override', params: { frequency: 0.9, rate: 2 }, strengthCurve: [{ pos: 0, value: 1 }, { pos: 1, value: 0 }] }),
          ],
        }),
      ]),
      {
        name: 'fx-view-faces',
        description: 'side view faces on a rig with height: travel (front), expand (left), rotate (right), pattern by space (back), travel spot (bottom), noise in an area on the front face',
        bpm: 120,
        state: {
          fixtures: heightRig(),
          effects: [
            fx('faces-a', 'color', ['tower', 'low', 'mid', 'high', 'truss'], {
              motion: [
                seg('travel', { end: 0.2, view: 'front', origin: { x: 0.2, y: -0.8 }, target: { x: 0.8, y: 0 } }),
                seg('expand', { start: 0.2, end: 0.4, view: 'left', origin: { x: 0.5, y: -0.3 }, radius: 0.5 }),
                seg('rotate', { start: 0.4, end: 0.6, view: 'right', origin: { x: 0.5, y: -0.4 } }),
                seg('pattern', { start: 0.6, end: 0.8, view: 'back', pattern: { unit: 'space', shape: 'stripes', order: 'drawn', fold: 1, line: { from: { x: 0.2, y: 0 }, to: { x: 0.2, y: -0.8 } } } }),
                seg('travel', { start: 0.8, view: 'bottom', origin: { x: 0.2, y: 0.2 }, target: { x: 0.8, y: 0.8 }, width: 0.2 }),
              ],
            }),
            fx('faces-tex', 'intensity', ['low', 'mid', 'high', 'truss'], { texture: [tex('noise', { view: 'front', anchor: 'space', area: { center: { x: 0.6, y: -0.4 }, size: { x: 0.4, y: 0.5 } } })] }),
          ],
        },
        record: [...SECTION, ...around(100, 300, 500, 700, 900)],
      },
      onRig('fx-stacked-timing', 'stacked effects on shared fixtures: intensity motion in time mode (ping-pong, 700 ms), color texture once-hold, color motion with beat offset; PAR steps feed the common cycle', [
        fx('stack-int', 'intensity', FX_ALL, { motionTiming: timing({ mode: 'time', timeMs: 700 }, 'pingpong'), motion: [seg('travel', { easing: 'ease-in-out' })] }),
        fx('stack-tex', 'color', [FX.barH, ...pars], { textureTiming: timing(1.5, 'once-hold'), texture: [tex('noise', { end: 0.6 }), tex('strobe', { start: 0.6, params: { rate: 0.25, flash: 0.5 } })] }),
        fx('stack-motion', 'color', [...pars, FX.rgbw, FX.barV], { motionTiming: timing({ beatValue: 3, beatOffset: 0.5 }, 'pingpong'), motion: [seg('expand', { origin: { x: 0.3, y: 0.7 }, radius: 0.6 })] }),
      ], { record: [...every(0, 3000, 125), ...around(700, 1400, 1500)] }),
      onRig('fx-masks-categories', 'masks and categories: intensity (DIMMER only) on two PARs and the 16-bit dimmer, color (RGBW white, moving head color, not pan/tilt) on others', [
        fx('mask-int', 'intensity', [pars[0]!, pars[2]!, FX.dim16], { motion: [seg('travel', { origin: { x: 0, y: 0 }, target: { x: 1, y: 1 } })] }),
        fx('mask-color', 'color', [FX.rgbw, FX.mh, pars[1]!], { motion: [seg('expand', { origin: { x: 0.5, y: 0.4 }, radius: 0.4 })] }),
      ]),
      onRig('fx-tempo', 'beat-mode travel and texture under tempo changes: set_bpm_at 150 at 600 ms, request_speed 2 at 1200, 0.5 at 2400, align_beat at 3000', [
        fx('tempo-travel', 'color', FX_ALL, { motion: [seg('travel')], texture: [tex('strobe', { start: 0.5, params: { rate: 0.5, flash: 0.5 } })] }),
      ], {
        actions: [
          { at: 600, op: 'bpm', bpm: 150 },
          { at: 1200, op: 'speed', speed: 2 },
          { at: 2400, op: 'speed', speed: 0.5 },
          { at: 3000, op: 'align', tapMs: 2980 },
        ],
        record: [...every(0, 4000, 150), ...around(600, 1200, 2400, 3000)],
      }),
    ],
  };
}

/**
 * Golden scenarios of the modifier stage (packet 0x16 from
 * `ModifierInstance` models by `buildModifiersBin`): the six built-ins (real
 * wasm through the JS bridge) with a mid-run change each and all stacked,
 * and the deterministic probe plugin for every output × blend mode, every
 * signature (scalar, rgb on RGB / RGBW / RGBA / CMY heads, panTilt 8 and
 * 16 bit), every distribution mode / scope / grouping, channel-type targets,
 * fixture masks, stacking order, side view faces and tempo changes.
 */
import type { Fixture } from '~/utils/engine/core/fixture';
import type { BlendMode, ModifierInstance } from '~/utils/engine/types';
import type { ModifierInit } from '~/utils/engine/modifiers';
import type { Scenario, ScenarioGroup } from './scenario';
import { heightRig } from './effect-builders';
import { builtinModifier, probeModifier, type BuiltinName, type ProbeInit, type ProbeOutput } from './plugins';
import { at, bar, beats, chaser, channel, FULL, fixture, millis, movingHead, par } from './rig';
import { every } from './scenarios-effects';
import { around } from './scenarios-chasers';

// ── Rig ─────────────────────────────────────────

/** Fixture ids of `modifierRig`. */
export const MR = {
  front: 'tube-front', right: 'tube-right', rgbw: 'par-rgbw', rgba: 'par-rgba', cmy: 'par-cmy',
  mh16: 'mh16', mh8: 'mh8', dimA: 'dim-a', dimB: 'dim-b', drgb: 'par-drgb',
} as const;

/**
 * The modifier rig (one universe): an 8-head DRGB tube with a playing
 * dimmer, a 6-head RGB tube, RGBW / RGBA / CMY PARs, 16-bit and 8-bit
 * moving heads, two plain dimmers (beat and time chasers), a DRGB PAR with
 * playing colors.
 */
export function modifierRig(): Fixture[] {
  const pulse = chaser([255, 120, 200, 40], beats(0.5), beats(0.25));
  return [
    bar(MR.front, 1, { x: 0.5, y: 0.2 }, 8, 0.6, ['DIMMER', 'RED', 'GREEN', 'BLUE'], h => ({ DIMMER: pulse, RED: FULL(), GREEN: at(40 + h * 20), BLUE: at(0) })),
    bar(MR.right, 33, { x: 0.85, y: 0.5, rotation: 90 }, 6, 0.4, ['RED', 'GREEN', 'BLUE'], h => ({ RED: at(h * 40), GREEN: chaser([200, 60, 255], beats(1)), BLUE: FULL() })),
    par(MR.rgbw, 51, { x: 0.15, y: 0.3 }, ['DIMMER', 'RED', 'GREEN', 'BLUE', 'WHITE'], { DIMMER: FULL(), RED: at(200), GREEN: at(100), BLUE: at(50), WHITE: at(120) }),
    par(MR.rgba, 56, { x: 0.3, y: 0.7 }, ['DIMMER', 'RED', 'GREEN', 'BLUE', 'AMBER'], { DIMMER: pulse, RED: at(60), GREEN: at(220), BLUE: at(140), AMBER: at(90) }),
    par(MR.cmy, 61, { x: 0.6, y: 0.85 }, ['DIMMER', 'CYAN', 'MAGENTA', 'YELLOW'], { DIMMER: FULL(), CYAN: at(30), MAGENTA: at(180), YELLOW: at(90) }),
    movingHead(MR.mh16, 65, { x: 0.4, y: 0.45 }, true, { pan: chaser([30, 220], beats(1), beats(0.5)), panFine: at(128), tilt: at(100), tiltFine: at(10) }),
    movingHead(MR.mh8, 73, { x: 0.7, y: 0.6 }, false, { pan: at(60), tilt: chaser([200, 90], millis(600), millis(200)), color: [255, 40, 160] }),
    fixture(MR.dimA, 79, { x: 0.25, y: 0.5 }, [channel('DIMMER', 0, chaser([255, 0, 180], millis(400), millis(150)))]),
    fixture(MR.dimB, 80, { x: 0.75, y: 0.3 }, [channel('DIMMER', 0, chaser([90, 255], beats(0.75), beats(0)))]),
    par(MR.drgb, 81, { x: 0.9, y: 0.9 }, ['DIMMER', 'RED', 'GREEN', 'BLUE'], { DIMMER: FULL(), RED: chaser([255, 0, 0], beats(0.75)), GREEN: chaser([0, 255, 0], beats(0.75)), BLUE: chaser([0, 0, 255], beats(0.75)) }),
  ];
}

// ── Helpers ─────────────────────────────────────

/** Recorded times: every 100 ms over 2 s plus the change boundary. */
const TIMES = [...every(0, 2000, 100), ...around(1000), 1250, 1750];

/** Copy of `m` with patched fields (params merge). */
function patch(m: ModifierInstance, p: Partial<ModifierInstance> & { mode?: ModifierInstance['distribution']['mode'] }): ModifierInstance {
  const next = JSON.parse(JSON.stringify(m)) as ModifierInstance;
  const { params, mode, ...rest } = p;
  Object.assign(next, rest);
  if (params) next.params = { ...next.params, ...params };
  if (mode) next.distribution.mode = mode;
  return next;
}

/** A single built-in with defaults, then `change` at 1000 ms. */
function single(name: BuiltinName, description: string, init: ModifierInit, change: Parameters<typeof patch>[1]): Scenario {
  const m = builtinModifier(name, `golden-${name}`, init);
  return {
    name: `mod-${name}`,
    description,
    bpm: 120,
    state: { fixtures: modifierRig(), modifiers: [m] },
    actions: [{ at: 1000, op: 'state', patch: { modifiers: [patch(m, change)] } }],
    record: TIMES,
  };
}

/** A probe scenario on the modifier rig. */
function probes(name: string, description: string, modifiers: ModifierInstance[], extra: Partial<Scenario> = {}): Scenario {
  return { name, description, bpm: 120, state: { fixtures: modifierRig(), modifiers }, record: TIMES, ...extra };
}

/** Probe instance shorthand. */
const probe = (output: ProbeOutput, id: string, init: ProbeInit) => probeModifier(output, id, init);

/** One probe scenario per output mode: every blend on scalar, plus an rgb and a panTilt instance. */
function outputScenario(output: ProbeOutput, i: number): Scenario {
  // min lowers the PAR dimmers first, max (after it) raises two of them again:
  // max on an untouched value can only show where the output exceeds the base.
  const blends: BlendMode[] = ['add', 'override', 'multiply', 'min', 'max'];
  const targets: Partial<ModifierInstance>[] = [
    { targetFixtureIds: [MR.front], targetChannels: ['DIMMER'] },
    { targetFixtureIds: [MR.dimA, MR.dimB], targetChannels: ['DIMMER'] },
    { targetFixtureIds: [MR.drgb], targetChannels: [] },
    { targetFixtureIds: [MR.rgbw, MR.rgba, MR.cmy], targetChannels: ['DIMMER'] },
    { targetFixtureIds: [MR.rgba, MR.cmy], targetChannels: ['DIMMER'] },
  ];
  // Bipolar max on a full dimmer needs outputs above 1 (bias 0: range 0–2).
  const params = (b: BlendMode): Record<string, number> => (output === 'bipolar' && b === 'max' ? { p2: 0 } : {});
  const scalar = blends.map((blendMode, k) => probe(output, `${output}-${blendMode}`, { ...targets[k], blendMode, strength: 0.6 + 0.1 * k, speed: beats(1 + k * 0.5), params: params(blendMode) }));
  const rgbBlend = (['add', 'multiply', 'max'] as const)[i]!;
  const ptBlend = (['override', 'min', 'add'] as const)[i]!;
  return probes(`probe-${output}`, `probe with ${output} output: scalar add / override / multiply on separate fixtures, min then max on the PAR dimmers, rgb (${rgbBlend}) on RGBW / RGBA / CMY PARs and the RGB tube, panTilt (${ptBlend}) on 16-bit and 8-bit moving heads`, [
    ...scalar,
    probe(output, `${output}-rgb`, { signature: 'rgb', blendMode: rgbBlend, strength: 0.9, targetFixtureIds: [MR.rgbw, MR.rgba, MR.cmy, MR.right], speed: millis(1300) }),
    probe(output, `${output}-pt`, { signature: 'panTilt', blendMode: ptBlend, strength: 0.75, targetFixtureIds: [MR.mh16, MR.mh8], speed: beats(2) }),
  ]);
}

// ── Scenarios ───────────────────────────────────

/** The modifier scenarios. */
export function modifierScenarios(): ScenarioGroup {
  const stack = [
    builtinModifier('waveform', 'stack-wave', { blendMode: 'add', strength: 0.8 }),
    builtinModifier('noise', 'stack-noise', { blendMode: 'multiply', speed: millis(500) }),
    builtinModifier('sequencer', 'stack-seq', { blendMode: 'max', strength: 0.6 }),
    builtinModifier('mirror-runner', 'stack-runner', { blendMode: 'min', speed: beats(2) }),
    builtinModifier('color-adjust', 'stack-color', { blendMode: 'override', strength: 0.7 }),
    builtinModifier('corner-wave', 'stack-corner', { blendMode: 'add', strength: 0.5, speed: millis(1200) }),
  ];
  const all = { targetChannels: [] as ModifierInstance['targetChannels'] };
  return {
    group: 'modifiers',
    scenarios: [
      single('waveform', 'waveform defaults (beat speed); at 1000 ms linear distribution, invert, time speed', { speed: beats(1) }, { mode: 'linear', params: { invert: true }, speed: millis(1500) }),
      single('noise', 'noise defaults (time speed); at 1000 ms radial distribution, rangeMin 0.2, frequency 0.9', { speed: millis(600) }, { mode: 'radial', params: { rangeMin: 0.2, frequency: 0.9 } }),
      single('sequencer', 'sequencer defaults (beat speed); at 1000 ms linear distribution, 3x3 steps, transition 0.5', { speed: beats(0.5) }, { mode: 'linear', params: { steps: { groups: 3, steps: 3, cells: [[true, false, false], [false, true, false], [false, false, true]] }, transition: 0.5 } }),
      single('mirror-runner', 'mirror-runner defaults (beat speed); at 1000 ms frontBack mirror, tail 0.6, reverse', { speed: beats(2) }, { params: { mirror: 'frontBack', tail: 0.6, reverse: true } }),
      single('color-adjust', 'color-adjust defaults (time speed); at 1000 ms palette mode, alternate arrange, radial distribution', { speed: millis(1000) }, { mode: 'radial', params: { mode: 'palette', arrange: 'alternate' } }),
      single('corner-wave', 'corner-wave defaults (beat speed); at 1000 ms direction in, 2 sources, spacing 0.4, time speed', { speed: beats(1) }, { params: { direction: 'in', sources: 2, spacing: 0.4 }, speed: millis(900) }),
      {
        name: 'mod-stack-builtins',
        description: 'all six built-ins stacked with mixed blends / strengths at 128 bpm; at 1000 ms noise removed and stack-seq replaced by mirror-runner (same id)',
        bpm: 128,
        state: { fixtures: modifierRig(), modifiers: stack },
        actions: [{
          at: 1000,
          op: 'state',
          patch: { modifiers: [stack[0]!, builtinModifier('mirror-runner', 'stack-seq', { blendMode: 'max', strength: 0.6, params: { mirror: 'off' } }), stack[3]!, stack[4]!, stack[5]!] },
        }],
        record: TIMES,
      },
      outputScenario('bipolar', 0),
      outputScenario('absolute', 1),
      outputScenario('scale', 2),
      probes('probe-distribution-modes', 'probe (absolute, override) per distribution mode on separate fixtures: none, linear reversed, radial, conical, order with a drawn line', [
        probe('absolute', 'dist-none', { ...all, blendMode: 'override', targetFixtureIds: [MR.dimA, MR.dimB] }),
        probe('absolute', 'dist-linear', { ...all, blendMode: 'override', targetFixtureIds: [MR.front], distribution: { mode: 'linear', origin: { x: 0.2, y: 0.2 }, end: { x: 0.8, y: 0.25 }, reverse: true } }),
        probe('absolute', 'dist-radial', { ...all, blendMode: 'override', targetFixtureIds: [MR.right, MR.drgb], distribution: { mode: 'radial', origin: { x: 0.85, y: 0.6 }, end: { x: 0.85, y: 0.9 } } }),
        probe('absolute', 'dist-conical', { ...all, blendMode: 'override', targetFixtureIds: [MR.rgbw, MR.rgba, MR.cmy], distribution: { mode: 'conical', origin: { x: 0.35, y: 0.6 }, end: { x: 0.5, y: 0.6 } } }),
        probe('absolute', 'dist-order', { ...all, blendMode: 'override', targetFixtureIds: [MR.mh16, MR.mh8], distribution: { mode: 'order', order: { line: { a: { x: 0.8, y: 0.6 }, b: { x: 0.3, y: 0.4 } } } } }),
      ]),
      probes('probe-distribution-grouping', 'probe scope within (offset none / order) on the tubes, across linear with grouping everyN 3, sections 2, random (seed 7)', [
        probe('absolute', 'within-none', { ...all, blendMode: 'override', targetFixtureIds: [MR.front], distribution: { scope: 'within', mode: 'linear' } }),
        probe('absolute', 'within-order', { ...all, blendMode: 'override', targetFixtureIds: [MR.right, MR.rgbw], distribution: { scope: 'within', mode: 'linear', withinOffset: 'order' } }),
        probe('absolute', 'group-every', { ...all, blendMode: 'override', targetFixtureIds: [MR.rgba, MR.cmy, MR.drgb], distribution: { mode: 'linear', origin: { x: 0.2, y: 0.5 }, end: { x: 0.9, y: 0.9 }, grouping: { kind: 'everyN', n: 3 } } }),
        probe('absolute', 'group-sections', { ...all, blendMode: 'override', targetFixtureIds: [MR.mh16, MR.mh8], distribution: { mode: 'radial', grouping: { kind: 'sections', n: 2 } } }),
        probe('absolute', 'group-random', { ...all, blendMode: 'override', targetFixtureIds: [MR.dimA, MR.dimB], distribution: { mode: 'order', grouping: { kind: 'random', n: 2, seed: 7 } } }),
      ]),
      probes('probe-channel-types', 'probe scalar on channel types: RED + GREEN, PAN + TILT (16-bit coarse), WHITE + AMBER, CYAN; all channels of one PAR (no target types)', [
        probe('bipolar', 'types-rg', { targetChannels: ['RED', 'GREEN'], targetFixtureIds: [MR.front, MR.drgb], blendMode: 'add' }),
        probe('absolute', 'types-pt', { targetChannels: ['PAN', 'TILT'], blendMode: 'max', strength: 0.8 }),
        probe('scale', 'types-wa', { targetChannels: ['WHITE', 'AMBER', 'CYAN'], blendMode: 'override' }),
        probe('absolute', 'types-all', { targetChannels: [], targetFixtureIds: [MR.rgbw], blendMode: 'min', params: { p0: 0.3 } }),
      ]),
      probes('probe-stacked', 'four probe instances on the same fixtures in order (absolute add, scale multiply, bipolar override, absolute max) with params; order matters', [
        probe('absolute', 'stk-1', { ...all, blendMode: 'add', strength: 0.4, params: { p1: 0.5 } }),
        probe('scale', 'stk-2', { ...all, blendMode: 'multiply', speed: millis(700), params: { p0: 0.25 } }),
        probe('bipolar', 'stk-3', { signature: 'rgb', blendMode: 'override', strength: 0.5, speed: beats(0.5, 0.25) }),
        probe('absolute', 'stk-4', { signature: 'panTilt', blendMode: 'max', params: { p2: 0.1, p1: 0.8 } }),
      ]),
      {
        name: 'probe-view-faces',
        description: 'probe instances computing on side faces (rig with height): scalar front / left (linear), rgb right / back (radial), scalar bottom (conical)',
        bpm: 120,
        state: {
          fixtures: heightRig(),
          modifiers: [
            probe('absolute', 'face-front', { ...all, view: 'front', blendMode: 'override', targetFixtureIds: ['tower'] }),
            probe('absolute', 'face-left', { ...all, view: 'left', blendMode: 'override', targetFixtureIds: ['low', 'mid'], distribution: { mode: 'linear', origin: { x: 0.2, y: -0.1 }, end: { x: 0.8, y: -0.6 } } }),
            probe('scale', 'face-right', { signature: 'rgb', view: 'right', blendMode: 'multiply', targetFixtureIds: ['tower', 'high'], distribution: { mode: 'radial', origin: { x: 0.5, y: -0.4 }, end: { x: 0.5, y: 0 } } }),
            probe('bipolar', 'face-back', { signature: 'rgb', view: 'back', blendMode: 'add', targetFixtureIds: ['truss', 'mid'], distribution: { mode: 'radial', origin: { x: 0.4, y: -0.5 }, end: { x: 0.6, y: -0.5 } } }),
            probe('absolute', 'face-bottom', { ...all, view: 'bottom', blendMode: 'max', targetFixtureIds: ['truss', 'high'], distribution: { mode: 'conical', origin: { x: 0.5, y: 0.5 }, end: { x: 0.7, y: 0.5 } } }),
          ],
        },
        record: TIMES,
      },
      probes('probe-tempo', 'probe in beat (with offset) and time speed under set_bpm_at 100 at 500 ms, request_speed 2 at 900 and 0.5 at 1600, align_beat at 2200', [
        probe('absolute', 'tempo-beat', { ...all, blendMode: 'override', targetFixtureIds: [MR.front, MR.right], speed: beats(1, 0.25) }),
        probe('absolute', 'tempo-time', { ...all, blendMode: 'override', targetFixtureIds: [MR.rgbw, MR.rgba, MR.drgb], speed: millis(800) }),
      ], {
        actions: [
          { at: 500, op: 'bpm', bpm: 100 },
          { at: 900, op: 'speed', speed: 2 },
          { at: 1600, op: 'speed', speed: 0.5 },
          { at: 2200, op: 'align', tapMs: 2150 },
        ],
        record: [...every(0, 3000, 100), ...around(500, 900, 1600, 2200)],
      }),
    ],
  };
}

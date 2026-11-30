/**
 * Golden scenarios of the output side: intensity (packet 0x18, master and
 * group dimmers), fader overrides (0x19), highlight (0x1A, both blink halves
 * through `set_wall_clock`), a rig across three universes with every stage
 * running, and all layers combined on the effect rig.
 */
import type { Fixture } from '~/utils/engine/core/fixture';
import type { ScenarioGroup } from './scenario';
import { effectRig, FX, FX_ALL, fx, seg, tex } from './effect-builders';
import { builtinModifier, probeModifier } from './plugins';
import { at, bar, beats, chaser, channel, fineChannel, FULL, fixture, millis, movingHead, par } from './rig';
import { around } from './scenarios-chasers';
import { every } from './scenarios-effects';

/** Shutter ranges: closed 0–9, open 10–255. */
const SHUTTER = { ranges: [{ kind: 'shutter' as const, min: 0, max: 9, freqStart: -1, freqEnd: -1 }, { kind: 'shutter' as const, min: 10, max: 255, freqStart: 0, freqEnd: 0 }] };
/** Color wheel: red 0–63, white 64–127, blue 128–255. */
const WHEEL = { ranges: [
  { kind: 'color' as const, min: 0, max: 63, rgb: [255, 0, 0] as [number, number, number] },
  { kind: 'color' as const, min: 64, max: 127, rgb: [255, 255, 255] as [number, number, number] },
  { kind: 'color' as const, min: 128, max: 255, rgb: [0, 0, 255] as [number, number, number] },
] };

/**
 * The output rig: DRGB PARs (one playing), an RGB bar without dimmer, a
 * 16-bit dimmer, an RGBW PAR (white fader), a wheel spot (dimmer, shutter,
 * color wheel) and a dimmer in universe 2.
 */
function outputRig(): Fixture[] {
  return [
    par('par-a', 1, { x: 0.2, y: 0.3 }, ['DIMMER', 'RED', 'GREEN', 'BLUE'], { DIMMER: chaser([255, 100], beats(0.5), beats(0.25)), RED: FULL(), GREEN: at(80), BLUE: at(10) }),
    par('par-b', 5, { x: 0.4, y: 0.3 }, ['DIMMER', 'RED', 'GREEN', 'BLUE'], { DIMMER: FULL(), RED: at(30), GREEN: FULL(), BLUE: at(200) }),
    bar('bar', 9, { x: 0.6, y: 0.5 }, 4, 0.3, ['RED', 'GREEN', 'BLUE'], h => ({ RED: at(250 - h * 30), GREEN: chaser([40, 220], millis(300), millis(100)), BLUE: at(h * 60) })),
    fixture('dim16', 21, { x: 0.8, y: 0.3 }, [channel('DIMMER', 0, chaser([255, 40], beats(1), beats(0.5)), { fine: 1 }), fineChannel(1, at(180))]),
    par('rgbw', 23, { x: 0.3, y: 0.7 }, ['RED', 'GREEN', 'BLUE', 'WHITE'], { RED: at(100), GREEN: at(50), BLUE: at(25), WHITE: at(10) }),
    fixture('spot', 27, { x: 0.7, y: 0.75 }, [
      channel('DIMMER', 0, at(140)),
      channel('STROBE', 1, at(0), { renderInfo: SHUTTER }),
      channel('COLOR_WHEEL', 2, at(200), { renderInfo: WHEEL }),
    ]),
    fixture('u2', 600, { x: 0.9, y: 0.9 }, [channel('DIMMER', 0, chaser([200, 0, 90], millis(250), millis(0)), { rangeMin: 10, rangeMax: 240 })]),
  ];
}

/** The rig across three universes. */
function multiUniverseRig(): Fixture[] {
  return [
    fixture('dim-u1', 1, { x: 0.1, y: 0.1 }, [channel('DIMMER', 0, chaser([255, 60], beats(0.5), beats(0.25)))]),
    bar('bar-60', 480, { x: 0.5, y: 0.3 }, 60, 0.8, ['RED', 'GREEN', 'BLUE'], h => ({ RED: at((h * 41) % 256), GREEN: FULL(), BLUE: at(h * 4) })),
    bar('straddle', 1021, { x: 0.4, y: 0.6 }, 2, 0.1, ['DIMMER', 'RED', 'GREEN', 'BLUE'], { DIMMER: FULL(), RED: FULL(), GREEN: at(90), BLUE: at(160) }),
    movingHead('mh-u3', 1100, { x: 0.7, y: 0.8 }, true, { pan: chaser([0, 255], beats(1), beats(0.5)), tilt: at(128), color: [255, 128, 0] }),
    par('par-u3', 1200, { x: 0.2, y: 0.85 }, ['DIMMER', 'RED', 'GREEN', 'BLUE'], { DIMMER: FULL(), RED: at(20), GREEN: at(240), BLUE: FULL() }),
  ];
}

/** The output scenarios. */
export function outputScenarios(): ScenarioGroup {
  return {
    group: 'output',
    scenarios: [
      {
        name: 'intensity-master-groups',
        description: 'master 0.7 with overlapping group dimmers (0.5, 0.8); at 500 ms master 0.3; at 1000 groups cleared; at 1500 master 1 and one group at 0; dimmer fixtures, RGB-only bar (color slots), 16-bit dimmer, ranged dimmer in universe 2',
        bpm: 120,
        state: {
          fixtures: outputRig(),
          master: 0.7,
          groupLevels: [{ fixtureIds: ['par-a', 'par-b', 'u2'], level: 0.5 }, { fixtureIds: ['par-b', 'bar', 'dim16', 'rgbw'], level: 0.8 }],
        },
        actions: [
          { at: 500, op: 'state', patch: { master: 0.3 } },
          { at: 1000, op: 'state', patch: { groupLevels: [] } },
          { at: 1500, op: 'state', patch: { master: 1, groupLevels: [{ fixtureIds: ['par-a', 'spot'], level: 0 }] } },
        ],
        record: [0, 250, ...around(500, 1000, 1500), 750, 1250, 1750, 2000],
      },
      {
        name: 'fader-overrides',
        description: 'fader overrides on a playing dimmer, a color channel, a ranged dimmer in universe 2 and an unpatched slot; at 600 ms changed; at 1200 cleared',
        bpm: 120,
        state: { fixtures: outputRig(), overrides: [[0, 17], [5, 255], [599, 99], [300, 42]] },
        actions: [
          { at: 600, op: 'state', patch: { overrides: [[0, 0], [10, 200], [599, 255]] } },
          { at: 1200, op: 'state', patch: { overrides: [] } },
        ],
        record: [0, 250, ...around(600, 1200), 900, 1500],
      },
      {
        name: 'highlight-blink',
        description: 'highlight on PAR, RGB bar, RGBW (white fader only), wheel spot (shutter / wheel stay open in the off half) over overrides on the same channels; both 250 ms blink halves; at 1000 ms other fixtures; at 1400 cleared',
        bpm: 120,
        state: { fixtures: outputRig(), highlightIds: ['par-a', 'bar', 'rgbw', 'spot'], overrides: [[1, 7], [27, 3]] },
        actions: [
          { at: 1000, op: 'state', patch: { highlightIds: ['par-b', 'dim16', 'u2'] } },
          { at: 1400, op: 'state', patch: { highlightIds: [] } },
        ],
        record: [0, ...around(250, 500, 750, 1000, 1250, 1400), 125, 375, 1600],
      },
      {
        name: 'multi-universe-full',
        description: 'three universes (60-pixel bar across 1/2, DRGB pair straddling 2/3, 16-bit moving head and PAR in 3) with a color travel effect, a waveform on dimmers, an rgb probe on the bar and a master at 0.8',
        bpm: 124,
        state: {
          fixtures: multiUniverseRig(),
          effects: [fx('mu-travel', 'color', ['bar-60', 'straddle', 'mh-u3', 'par-u3'], { motion: [seg('travel')] })],
          modifiers: [
            builtinModifier('waveform', 'mu-wave', { speed: beats(1), targetFixtureIds: ['dim-u1', 'straddle', 'par-u3'] }),
            probeModifier('absolute', 'mu-probe', { signature: 'rgb', blendMode: 'max', strength: 0.7, targetFixtureIds: ['bar-60', 'mh-u3'] }),
          ],
          master: 0.8,
        },
        record: [...every(0, 1500, 100), ...around(968)],
      },
      {
        name: 'combined-all-layers',
        description: 'effect rig with stacked effects (motion + texture), two modifiers, group dimmer, overrides and a highlight at once; at 800 ms the modifiers change and the highlight moves',
        bpm: 126,
        state: {
          fixtures: effectRig(),
          effects: [
            fx('all-motion', 'color', FX_ALL, { motion: [seg('expand', { radius: 0.6 })] }),
            fx('all-tex', 'intensity', FX_ALL, { texture: [tex('noise', { params: { hardness: 0.5 } })] }),
          ],
          modifiers: [
            builtinModifier('color-adjust', 'all-color', { strength: 0.6, targetFixtureIds: [FX.barH, FX.barV, FX.rgbw] }),
            probeModifier('scale', 'all-probe', { targetChannels: ['DIMMER'], blendMode: 'multiply' }),
          ],
          groupLevels: [{ fixtureIds: [...FX.pars], level: 0.6 }],
          overrides: [[60, 33], [80, 250]],
          highlightIds: [FX.mh],
        },
        actions: [{
          at: 800,
          op: 'state',
          patch: {
            modifiers: [probeModifier('scale', 'all-probe', { targetChannels: ['DIMMER'], blendMode: 'min', params: { p0: 0.5 } })],
            highlightIds: [FX.rgbw],
          },
        }],
        record: [...every(0, 1600, 100), ...around(800)],
      },
    ],
  };
}

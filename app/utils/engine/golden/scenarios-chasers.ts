/**
 * Golden scenarios of the steps layer (chasers): static values, playing
 * loops in beat and time mode, per-step lengths, ping-pong / once-hold,
 * common cycles, fades across units, tempo and speed changes, 16-bit pairs,
 * range remap and fixtures across several universes. Times are recorded just
 * before, at and after step and fade boundaries (120 bpm: 1 beat = 500 ms).
 */
import type { ScenarioGroup } from './scenario';
import { at, bar, beats, chaser, channel, fineChannel, FULL, fixture, millis, movingHead, par } from './rig';

/** `t − 1, t, t + 1` for every boundary `t` (clamped at 0). */
export function around(...ts: number[]): number[] {
  return ts.flatMap(t => [t - 1, t, t + 1]).filter(t => t >= 0);
}

/** The chaser scenarios. */
export function chaserScenarios(): ScenarioGroup {
  return {
    group: 'chasers',
    scenarios: [
      {
        name: 'chaser-static',
        description: 'static scenes: single values, an RGBW PAR, a stopped 3-step chaser showing its edit step 2, a playing 1-step chaser',
        bpm: 120,
        constant: true,
        state: {
          fixtures: [
            fixture('dim-1', 1, { x: 0.2, y: 0.5 }, [channel('DIMMER', 0, at(200))]),
            par('rgbw', 2, { x: 0.4, y: 0.5 }, ['DIMMER', 'RED', 'GREEN', 'BLUE', 'WHITE'], { DIMMER: FULL(), RED: at(12), GREEN: at(250), BLUE: at(99), WHITE: at(1) }),
            fixture('stopped', 7, { x: 0.6, y: 0.5 }, [channel('DIMMER', 0, chaser([10, 20, 30], beats(0.5), beats(0.25), { isPlaying: false, activeEditStep: 2 }))]),
            fixture('one-step', 8, { x: 0.8, y: 0.5 }, [channel('DIMMER', 0, chaser([77], beats(0.5), beats(0.25), { isPlaying: true }))]),
          ],
        },
        record: [0, 16, 500, 1000],
      },
      {
        name: 'chaser-loop-beat',
        description: 'looping beat-mode chasers: fade < step, no fade, beat offset with fade = step, fade > step, ms fade on beat steps',
        bpm: 120,
        state: {
          fixtures: [
            fixture('a', 1, { x: 0.1, y: 0.5 }, [channel('DIMMER', 0, chaser([255, 0, 128, 64], beats(0.5), beats(0.25)))]),
            fixture('b', 2, { x: 0.3, y: 0.5 }, [channel('DIMMER', 0, chaser([10, 200], beats(1), beats(0)))]),
            fixture('c', 3, { x: 0.5, y: 0.5 }, [channel('DIMMER', 0, chaser([0, 255, 100], beats(0.5, 0.25), beats(0.5)))]),
            fixture('d', 4, { x: 0.7, y: 0.5 }, [channel('DIMMER', 0, chaser([255, 30], beats(0.25), beats(0.5)))]),
            fixture('e', 5, { x: 0.9, y: 0.5 }, [channel('DIMMER', 0, chaser([40, 220, 0], beats(1), millis(200)))]),
          ],
        },
        record: [0, ...around(125, 250, 375, 500, 625, 700, 1000, 1250, 2000), 3100],
      },
      {
        name: 'chaser-loop-time',
        description: 'looping time-mode chasers: ms fades, a beat fade on ms steps, hard steps',
        bpm: 120,
        state: {
          fixtures: [
            fixture('a', 1, { x: 0.2, y: 0.5 }, [channel('DIMMER', 0, chaser([255, 0, 90], millis(300), millis(100)))]),
            fixture('b', 2, { x: 0.5, y: 0.5 }, [channel('DIMMER', 0, chaser([20, 240], millis(400), beats(0.25)))]),
            fixture('c', 3, { x: 0.8, y: 0.5 }, [channel('DIMMER', 0, chaser([5, 60, 180, 250], millis(250), millis(0)))]),
          ],
        },
        record: [0, ...around(100, 125, 250, 300, 400, 525, 600, 750, 1000, 1200), 2000],
      },
      {
        name: 'chaser-step-lengths',
        description: 'own step lengths: beats with fade, a zero-length step, time mode, fewer lengths than steps',
        bpm: 120,
        state: {
          fixtures: [
            fixture('a', 1, { x: 0.2, y: 0.5 }, [channel('DIMMER', 0, chaser([255, 0, 128, 64], beats(0.5), beats(0.125), { stepLengths: [0.5, 1, 0.25, 0.25] }))]),
            fixture('b', 2, { x: 0.4, y: 0.5 }, [channel('DIMMER', 0, chaser([255, 77, 30], beats(0.5), beats(0), { stepLengths: [1, 0, 0.5] }))]),
            fixture('c', 3, { x: 0.6, y: 0.5 }, [channel('DIMMER', 0, chaser([10, 200, 90], millis(300), millis(50), { stepLengths: [200, 500, 100] }))]),
            fixture('d', 4, { x: 0.8, y: 0.5 }, [channel('DIMMER', 0, chaser([0, 120, 255], beats(0.5), beats(0.1), { stepLengths: [2] }))]),
          ],
        },
        record: [0, ...around(63, 250, 500, 700, 750, 800, 875, 1000, 1250, 1500), 1750, 2400],
      },
      {
        name: 'chaser-pingpong',
        description: 'ping-pong chasers: beat steps with fade (turn at 1 s), time steps (turn at 600 ms), own step lengths',
        bpm: 120,
        state: {
          fixtures: [
            fixture('a', 1, { x: 0.2, y: 0.5 }, [channel('DIMMER', 0, chaser([0, 100, 200, 255], beats(0.5), beats(0.25), { playback: 'pingpong' }))]),
            fixture('b', 2, { x: 0.5, y: 0.5 }, [channel('DIMMER', 0, chaser([255, 0, 128], millis(200), millis(80), { playback: 'pingpong' }))]),
            fixture('c', 3, { x: 0.8, y: 0.5 }, [channel('DIMMER', 0, chaser([30, 230], beats(0.5), beats(0.2), { playback: 'pingpong', stepLengths: [1, 0.5] }))]),
          ],
        },
        record: [0, ...around(125, 250, 600, 680, 750, 1000, 1125, 1200, 1500, 2000, 2250), 2500, 3000],
      },
      {
        name: 'chaser-once-hold',
        description: 'once-hold chasers: beat steps with fade, time steps, a negative beat offset (clock before the section)',
        bpm: 120,
        state: {
          fixtures: [
            fixture('a', 1, { x: 0.2, y: 0.5 }, [channel('DIMMER', 0, chaser([0, 255, 50], beats(0.5), beats(0.25), { playback: 'once-hold' }))]),
            fixture('b', 2, { x: 0.5, y: 0.5 }, [channel('DIMMER', 0, chaser([10, 240], millis(300), millis(100), { playback: 'once-hold' }))]),
            fixture('c', 3, { x: 0.8, y: 0.5 }, [channel('DIMMER', 0, chaser([90, 180, 255], beats(0.5, -0.5), beats(0.25), { playback: 'once-hold' }))]),
          ],
        },
        record: [0, 100, ...around(250, 375, 400, 500, 600, 750, 1000), 1500, 3000],
      },
      {
        name: 'chaser-cycle',
        description: 'common cycles: longer and shorter than the steps (beat), time mode, ping-pong with a cycle',
        bpm: 120,
        state: {
          fixtures: [
            fixture('a', 1, { x: 0.2, y: 0.5 }, [channel('DIMMER', 0, chaser([255, 0], beats(1), beats(0.25), { cycle: 3 }))]),
            fixture('b', 2, { x: 0.4, y: 0.5 }, [channel('DIMMER', 0, chaser([255, 0, 128, 64], beats(0.5), beats(0.25), { cycle: 1.5 }))]),
            fixture('c', 3, { x: 0.6, y: 0.5 }, [channel('DIMMER', 0, chaser([20, 140, 250], millis(300), millis(60), { cycle: 700 }))]),
            fixture('d', 4, { x: 0.8, y: 0.5 }, [channel('DIMMER', 0, chaser([0, 255], beats(1), beats(0.5), { cycle: 5, playback: 'pingpong' }))]),
          ],
        },
        record: [0, ...around(500, 700, 750, 1000, 1400, 1500, 2100, 2250, 2500), 3000, 3500, 4000],
      },
      {
        name: 'chaser-tempo',
        description: 'tempo layers: set_bpm_at 140 / 90, request_speed 2 and 0.5 (switch on the next common beat), align_beat; beat and time chasers, ms fade on beat steps',
        bpm: 120,
        state: {
          fixtures: [
            fixture('beat', 1, { x: 0.2, y: 0.5 }, [channel('DIMMER', 0, chaser([255, 0, 128, 64], beats(0.5), beats(0.25)))]),
            fixture('time', 2, { x: 0.4, y: 0.5 }, [channel('DIMMER', 0, chaser([10, 200, 90], millis(300), millis(100)))]),
            fixture('mixed', 3, { x: 0.6, y: 0.5 }, [channel('DIMMER', 0, chaser([0, 255], beats(1), millis(150)))]),
            fixture('mixed-2', 4, { x: 0.8, y: 0.5 }, [channel('DIMMER', 0, chaser([255, 40], millis(400), beats(0.25)))]),
          ],
        },
        actions: [
          { at: 1000, op: 'bpm', bpm: 140 },
          { at: 2003, op: 'bpm', bpm: 90 },
          { at: 2500, op: 'speed', speed: 2 },
          { at: 4000, op: 'speed', speed: 0.5 },
          { at: 5000, op: 'align', tapMs: 4950 },
        ],
        record: [0, 250, 500, ...around(1000, 2003), 1214, 1500, 2400, 2500, 2700, 3000, 3300, 3700, 4000, 4300, 4700, 5000, 5100, 5300, 5600, 6000],
      },
      {
        name: 'chaser-16bit',
        description: '16-bit pairs: dimmer (coarse playing, fine static), pan (coarse and fine playing), tilt static, 16-bit red',
        bpm: 120,
        state: {
          fixtures: [
            fixture('dim16', 1, { x: 0.2, y: 0.5 }, [
              channel('DIMMER', 0, chaser([0, 128, 255], beats(0.5), beats(0.25)), { fine: 1 }),
              fineChannel(1, at(200)),
              channel('RED', 2, chaser([255, 10], beats(1), beats(0.5)), { fine: 3 }),
              fineChannel(3, chaser([0, 255], beats(0.25), beats(0.125))),
            ]),
            movingHead('mh16', 11, { x: 0.6, y: 0.5 }, true, {
              pan: chaser([0, 255, 128], beats(0.5), beats(0.25)),
              panFine: chaser([255, 0], beats(0.25), beats(0.1)),
              tilt: at(100),
              tiltFine: at(77),
            }),
          ],
        },
        record: [0, 62, 125, 187, 250, 375, 500, 750, 1000, 1500],
      },
      {
        name: 'chaser-range',
        description: 'channel range remap: narrowed playing dimmer, inverted red range, a single-value range, 16-bit dimmer with range',
        bpm: 120,
        state: {
          fixtures: [
            fixture('ranged', 1, { x: 0.3, y: 0.5 }, [
              channel('DIMMER', 0, chaser([0, 255, 128], beats(0.5), beats(0.25)), { rangeMin: 20, rangeMax: 200 }),
              channel('RED', 1, chaser([0, 255], beats(1), beats(0.5)), { rangeMin: 255, rangeMax: 0 }),
              channel('GREEN', 2, at(255), { rangeMin: 50, rangeMax: 50 }),
              channel('BLUE', 3, chaser([255, 90], beats(0.5), beats(0)), { rangeMin: 0, rangeMax: 100 }),
            ]),
            fixture('ranged-16', 5, { x: 0.7, y: 0.5 }, [
              channel('DIMMER', 0, chaser([0, 255], beats(0.5), beats(0.25)), { fine: 1, rangeMin: 30, rangeMax: 220 }),
              fineChannel(1, at(128)),
            ]),
          ],
        },
        record: [0, 62, 125, 250, 375, 500, 625, 750, 1000],
      },
      {
        name: 'chaser-multi-universe',
        description: 'fixtures in universes 1–3: a 30-pixel RGB bar across the 1/2 boundary, a 2-head DRGB bar straddling the 2/3 boundary (1022–1029), a 16-bit moving head in universe 3; playing chasers',
        bpm: 128,
        state: {
          fixtures: [
            fixture('u1', 1, { x: 0.1, y: 0.2 }, [channel('DIMMER', 0, chaser([255, 0, 128], beats(0.5), beats(0.25)))]),
            bar('bar-30', 470, { x: 0.5, y: 0.3 }, 30, 0.6, ['RED', 'GREEN', 'BLUE'], h => ({ RED: at((h * 37) % 256), GREEN: chaser([h * 8, 255 - h * 8], beats(0.5), beats(0.25)), BLUE: at(h % 2 ? 255 : 0) })),
            bar('straddle', 1022, { x: 0.5, y: 0.6 }, 2, 0.1, ['DIMMER', 'RED', 'GREEN', 'BLUE'], { DIMMER: chaser([255, 60], millis(300), millis(100)), RED: FULL(), GREEN: at(30), BLUE: at(200) }),
            movingHead('mh-u3', 1100, { x: 0.8, y: 0.8 }, true, { pan: chaser([0, 255], beats(1), beats(0.5)), tilt: at(128), tiltFine: at(64) }),
          ],
        },
        record: [0, 117, 234, 351, 468, 600, 937, 1500],
      },
    ],
  };
}

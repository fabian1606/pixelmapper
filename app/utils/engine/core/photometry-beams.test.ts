/**
 * One-pass photometry of all beams (`buildBeamPhotometries`, used by
 * `Fixture.getPhotometry` on the first beam lookup): identical descriptors
 * to building beam by beam, and linear in the channel count.
 */
import { describe, expect, it } from 'vitest';
import { Fixture } from './fixture';
import { Beam } from './beam';
import type { Channel, RenderRange } from './channel';
import { buildBeamPhotometries, buildBeamPhotometry, buildFixturePhotometry } from './photometry';

/** Plain channel with a static chaser. */
function ch(partial: Partial<Channel> & Pick<Channel, 'type' | 'role' | 'addressOffset'>): Channel {
  return {
    colorValue: '#FFFFFF',
    defaultValue: 0,
    chaserConfig: {
      stepValues: [0], stepsCount: 1, activeEditStep: 0, isPlaying: false,
      stepDuration: { mode: 'beat', timeMs: 1000, beatValue: 1, beatOffset: 0 },
      fadeDuration: { mode: 'beat', timeMs: 0, beatValue: 0, beatOffset: 0 },
    },
    ...partial,
  };
}

const WHEEL: RenderRange[] = [{ kind: 'color', min: 0, max: 127, rgb: [255, 0, 0] }, { kind: 'color', min: 128, max: 255, rgb: [0, 0, 255], rgbEnd: [0, 255, 0] }] as RenderRange[];
const SHUTTER: RenderRange[] = [{ kind: 'shutter', min: 0, max: 9, freqStart: 0, freqEnd: 0 }, { kind: 'shutter', min: 10, max: 255, freqStart: 1, freqEnd: 20 }] as RenderRange[];

/** A strip of `heads` RGB heads plus global dimmer / wheel / shutter, a fine channel and a channel of an unknown beam. */
function strip(heads: number, startAddress = 513): Fixture {
  const channels: Channel[] = [
    ch({ type: 'DIMMER', role: 'DIMMER', addressOffset: 0 }),
    ch({ type: 'COLOR_WHEEL', role: 'COLOR_WHEEL', addressOffset: 1, renderInfo: { ranges: WHEEL } } as Partial<Channel> as Channel),
    ch({ type: 'SHUTTER', role: 'SHUTTER', addressOffset: 2, renderInfo: { ranges: SHUTTER } } as Partial<Channel> as Channel),
  ];
  let o = 3;
  for (let h = 0; h < heads; h++) {
    const beamId = `head-${h}`;
    channels.push(ch({ type: 'RED', role: 'COLOR', colorValue: '#FF0000', addressOffset: o++, beamId }));
    channels.push(ch({ type: 'GREEN', role: 'COLOR', colorValue: '#00ff00', addressOffset: o++, beamId }));
    channels.push(ch({ type: 'BLUE', role: 'COLOR', colorValue: '', addressOffset: o++, beamId }));
    if (h % 7 === 0) channels.push(ch({ type: 'DIMMER', role: 'DIMMER', addressOffset: o++, beamId }));
    if (h % 11 === 0) channels.push(ch({ type: 'RED', role: 'COLOR', addressOffset: o++, beamId, isFine: true } as Partial<Channel> as Channel));
  }
  channels.push(ch({ type: 'DIMMER', role: 'DIMMER', addressOffset: o++, beamId: 'not-a-beam' }));
  const f = new Fixture('strip', channels, startAddress);
  f.beams = Array.from({ length: heads }, (_, h) => new Beam(`head-${h}`, h / heads, 0));
  return f;
}

describe('buildBeamPhotometries', () => {
  it('equals the beam-by-beam descriptors (order, LUTs, globals, fine and foreign channels)', () => {
    const f = strip(23);
    const ids = [...f.beams.map(b => b.id), 'missing-beam'];
    const all = buildBeamPhotometries(f, ids);
    for (const id of ids) expect(all.get(id)).toEqual(buildBeamPhotometry(f, id));
    // Global wheel tables are separate objects per beam (as before).
    expect(all.get('head-0')!.colorLuts[0]!.lut).not.toBe(all.get('head-1')!.colorLuts[0]!.lut);
  });

  it('Fixture.getPhotometry returns the same descriptors as before for every beam and the fixture level', () => {
    const f = strip(17);
    for (const b of f.beams) expect(f.getPhotometry(b.id)).toEqual(buildBeamPhotometry(f, b.id));
    expect(f.getPhotometry()).toEqual(buildBeamPhotometry(f));
    expect(f.getPhotometry('not-a-beam')).toEqual(buildBeamPhotometry(f, 'not-a-beam'));
    const map = buildFixturePhotometry(f);
    expect(map.get('')).toEqual(buildBeamPhotometry(f));
    for (const b of f.beams) expect(map.get(b.id)).toEqual(buildBeamPhotometry(f, b.id));
  });

  it('follows channel / address changes of the fixture (cache invalidation)', () => {
    const f = strip(5);
    const before = f.getPhotometry('head-2');
    f.startAddress = 1025;
    const moved = f.getPhotometry('head-2');
    expect(moved).not.toBe(before);
    expect(moved).toEqual(buildBeamPhotometry(f, 'head-2'));
    f.channels = f.channels.slice(0, 9);
    expect(f.getPhotometry('head-2')).toEqual(buildBeamPhotometry(f, 'head-2'));
  });

  it('reads each channel a bounded number of times for all beams of a large strip (no heads × channels scan)', () => {
    const f = strip(400);
    let reads = 0;
    const counted = new Proxy(f.channels, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) reads++;
        return Reflect.get(target, prop, receiver);
      },
    });
    f.channels = counted;
    for (const b of f.beams) f.getPhotometry(b.id);
    // One pass over the channels (beam by beam it was 400 × channels).
    expect(reads).toBeLessThanOrEqual(2 * counted.length);
  });
});

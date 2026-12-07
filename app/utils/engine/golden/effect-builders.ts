/**
 * Effect model builders and the effect rigs of the golden scenarios. The
 * effects are plain `Effect` objects from the app factories
 * (`createEffect`, `createMotionSegment`, `createTexture`) with fixed ids.
 */
import type { ChannelCategoryKey } from '~/utils/engine/channel-categories';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { SpeedConfig } from '~/utils/engine/types';
import type { Effect, LayerTiming, MotionKind, MotionSegment, Playback, Texture, TextureKind } from '~/utils/effects/types';
import { createEffect, createLayerTiming, createMotionSegment, createTexture } from '~/utils/effects/defaults';
import { at, bar, beats, chaser, channel, fineChannel, FULL, fixture, movingHead, par } from './rig';

// ── Builders ────────────────────────────────────

/** Layer timing: beat section of `beatValue` beats (or a full speed config) and playback. */
export function timing(speed: number | Partial<SpeedConfig>, playback: Playback = 'loop'): LayerTiming {
  const t = createLayerTiming(typeof speed === 'number' ? { beatValue: speed } : speed);
  t.playback = playback;
  return t;
}

let segmentCounter = 0;

/** Motion segment with a deterministic id. */
export function seg(kind: MotionKind, o: Partial<MotionSegment> = {}): MotionSegment {
  return createMotionSegment(kind, { id: `seg-${++segmentCounter}`, ...o });
}

/** Texture with a deterministic id. */
export function tex(kind: TextureKind, o: Partial<Texture> = {}): Texture {
  return createTexture(kind, { id: `tex-${++segmentCounter}`, ...o, params: { ...createTexture(kind).params, ...o.params } });
}

/** Effect options. */
export interface FxOpts {
  motion?: MotionSegment[];
  texture?: Texture[];
  /** Motion timing (default 2 beats loop). */
  motionTiming?: LayerTiming;
  /** Texture timing (default 2 beats loop). */
  textureTiming?: LayerTiming;
}

/**
 * An effect of `category` on `fixtureIds`. The layer is `motion` when it has
 * segments, else `texture`; an effect with both carries both (the engine
 * format allows it; used to reach the `front` texture anchor).
 */
export function fx(id: string, category: ChannelCategoryKey, fixtureIds: string[], o: FxOpts): Effect {
  const e = createEffect(category, o.motion?.length ? 'motion' : 'texture', fixtureIds, id);
  e.motion = { timing: o.motionTiming ?? timing(2), items: o.motion ?? [] };
  e.texture = { timing: o.textureTiming ?? timing(2), items: o.texture ?? [] };
  return e;
}

// ── Rigs ────────────────────────────────────────

/** Fixture ids of `effectRig`. */
export const FX = {
  barH: 'bar-h',
  barV: 'bar-v',
  pars: ['par-a', 'par-b', 'par-c', 'par-d'],
  dim16: 'dim16',
  mh: 'mh',
  rgbw: 'rgbw',
} as const;

/** All fixture ids of `effectRig`. */
export const FX_ALL: string[] = [FX.barH, FX.barV, ...FX.pars, FX.dim16, FX.mh, FX.rgbw];

/**
 * The effect rig (one universe): an 8-head DRGB bar (horizontal), an 8-head
 * RGB bar (vertical, no dimmer), four DRGB PARs (one with playing steps),
 * a 16-bit dimmer + 16-bit red, an 8-bit moving head (pan/tilt pass
 * through) and an RGBW PAR.
 */
export function effectRig(): Fixture[] {
  return [
    bar(FX.barH, 1, { x: 0.5, y: 0.2 }, 8, 0.7, ['DIMMER', 'RED', 'GREEN', 'BLUE'], h => ({ DIMMER: FULL(), RED: at(255), GREEN: at(30 * h), BLUE: at(255 - 30 * h) })),
    bar(FX.barV, 33, { x: 0.88, y: 0.6, rotation: 90 }, 8, 0.5, ['RED', 'GREEN', 'BLUE'], h => ({ RED: at(200), GREEN: at(255), BLUE: at(h * 25) })),
    par(FX.pars[0], 57, { x: 0.15, y: 0.5 }, ['DIMMER', 'RED', 'GREEN', 'BLUE'], { DIMMER: FULL(), RED: FULL(), GREEN: at(128), BLUE: at(0) }),
    par(FX.pars[1], 61, { x: 0.4, y: 0.6 }, ['DIMMER', 'RED', 'GREEN', 'BLUE'], { DIMMER: chaser([255, 120, 200, 60], beats(0.5), beats(0.25)), RED: at(90), GREEN: FULL(), BLUE: at(40) }),
    par(FX.pars[2], 65, { x: 0.6, y: 0.78 }, ['DIMMER', 'RED', 'GREEN', 'BLUE'], { DIMMER: FULL(), RED: at(10), GREEN: at(220), BLUE: FULL() }),
    par(FX.pars[3], 69, { x: 0.22, y: 0.88 }, ['DIMMER', 'RED', 'GREEN', 'BLUE'], { DIMMER: at(230), RED: FULL(), GREEN: FULL(), BLUE: FULL() }),
    fixture(FX.dim16, 73, { x: 0.5, y: 0.5 }, [
      channel('DIMMER', 0, at(200), { fine: 1 }),
      fineChannel(1, at(100)),
      channel('RED', 2, at(255), { fine: 3 }),
      fineChannel(3, at(255)),
    ]),
    movingHead(FX.mh, 77, { x: 0.35, y: 0.35 }, false, { pan: at(100), tilt: at(150), color: [255, 180, 60] }),
    par(FX.rgbw, 83, { x: 0.7, y: 0.4 }, ['RED', 'GREEN', 'BLUE', 'WHITE'], { RED: at(120), GREEN: at(160), BLUE: at(200), WHITE: FULL() }),
  ];
}

/**
 * A rig with height for the side view faces: a vertical 8-head RGB bar
 * (rolled 90°), PARs at different heights, a raised and tilted bar.
 */
export function heightRig(): Fixture[] {
  return [
    bar('tower', 1, { x: 0.3, y: 0.5, z: 0.4, rollZ: 90 }, 8, 0.6, ['RED', 'GREEN', 'BLUE'], h => ({ RED: FULL(), GREEN: at(h * 30), BLUE: at(120) })),
    par('low', 25, { x: 0.6, y: 0.3, z: 0.05 }, ['DIMMER', 'RED', 'GREEN', 'BLUE'], { DIMMER: FULL(), RED: FULL(), GREEN: FULL(), BLUE: at(50) }),
    par('mid', 29, { x: 0.7, y: 0.6, z: 0.3 }, ['DIMMER', 'RED', 'GREEN', 'BLUE'], { DIMMER: FULL(), RED: at(60), GREEN: FULL(), BLUE: FULL() }),
    par('high', 33, { x: 0.5, y: 0.8, z: 0.7 }, ['DIMMER', 'RED', 'GREEN', 'BLUE'], { DIMMER: FULL(), RED: FULL(), GREEN: at(100), BLUE: FULL() }),
    bar('truss', 37, { x: 0.55, y: 0.15, z: 0.6, tiltX: 30, rotation: 20 }, 6, 0.5, ['DIMMER', 'RED', 'GREEN', 'BLUE'], h => ({ DIMMER: FULL(), RED: at(255 - h * 20), GREEN: at(200), BLUE: at(h * 40) })),
  ];
}

/**
 * Fixture model builders of the golden scenarios: plain `Fixture` objects
 * shaped like the ones the OFL factory creates (coarse + fine channel pairs,
 * multi-head beams, roles), with explicit chasers.
 */
import type { Channel, ChannelRole } from '~/utils/engine/core/channel';
import type { ChannelChaserConfig, ChannelType, SpeedConfig } from '~/utils/engine/types';
import { Beam } from '~/utils/engine/core/beam';
import { Fixture } from '~/utils/engine/core/fixture';
import { WORLD_WIDTH } from '~/utils/engine/constants';

// ── Speeds and chasers ──────────────────────────

/** Speed config in beats. */
export function beats(beatValue: number, beatOffset = 0): SpeedConfig {
  return { mode: 'beat', timeMs: 1000, beatValue, beatOffset };
}

/** Speed config in milliseconds. */
export function millis(timeMs: number): SpeedConfig {
  return { mode: 'time', timeMs, beatValue: 1, beatOffset: 0 };
}

/** Extra chaser fields (playback, cycle, step lengths, edit step, stopped). */
export type ChaserExtra = Partial<Pick<ChannelChaserConfig, 'playback' | 'cycle' | 'stepLengths' | 'activeEditStep' | 'isPlaying'>>;

/** A chaser: one value = static scene, several = playing steps. */
export function chaser(values: number[], step: SpeedConfig = beats(0.5), fade: SpeedConfig = beats(0.25), extra: ChaserExtra = {}): ChannelChaserConfig {
  return {
    stepValues: values,
    stepsCount: values.length,
    activeEditStep: 0,
    isPlaying: values.length > 1,
    stepDuration: step,
    fadeDuration: values.length > 1 ? fade : beats(0),
    ...extra,
  };
}

/** Static full value. */
export const FULL = (): ChannelChaserConfig => chaser([255]);
/** Static value `v`. */
export const at = (v: number): ChannelChaserConfig => chaser([v]);

// ── Channels ────────────────────────────────────

/** Role of a channel type as the OFL factory maps it. */
function roleOf(type: ChannelType): ChannelRole {
  if (type === 'DIMMER') return 'DIMMER';
  if (['RED', 'GREEN', 'BLUE', 'WHITE', 'AMBER', 'CYAN', 'MAGENTA', 'YELLOW', 'UV', 'WARM_WHITE', 'COOL_WHITE', 'LIME', 'INDIGO'].includes(type)) return 'COLOR';
  if (type === 'COLOR_WHEEL') return 'COLOR_WHEEL';
  if (type === 'STROBE') return 'SHUTTER';
  return 'NONE';
}

/** Channel options. */
export interface ChannelOpts {
  beamId?: string;
  /** Fine byte offset (16-bit coarse channel). */
  fine?: number;
  rangeMin?: number;
  rangeMax?: number;
  renderInfo?: Channel['renderInfo'];
}

/** One coarse channel at `offset`. */
export function channel(type: ChannelType, offset: number, c: ChannelChaserConfig, o: ChannelOpts = {}): Channel {
  return {
    type,
    addressOffset: offset,
    role: roleOf(type),
    colorValue: '#FFFFFF',
    defaultValue: 0,
    chaserConfig: c,
    ...(o.beamId ? { beamId: o.beamId } : {}),
    ...(o.fine !== undefined ? { resolution: 2 as const, fineAddressOffsets: [o.fine] } : {}),
    ...(o.rangeMin !== undefined ? { rangeMin: o.rangeMin } : {}),
    ...(o.rangeMax !== undefined ? { rangeMax: o.rangeMax } : {}),
    ...(o.renderInfo ? { renderInfo: o.renderInfo } : {}),
  };
}

/** The fine byte of a 16-bit pair (GENERIC, role NONE, like the OFL factory). */
export function fineChannel(offset: number, c: ChannelChaserConfig, beamId?: string): Channel {
  return {
    type: 'GENERIC',
    addressOffset: offset,
    isFine: true,
    role: 'NONE',
    colorValue: '#ffffff',
    defaultValue: 0,
    chaserConfig: c,
    ...(beamId ? { beamId } : {}),
  };
}

/** Channels of a head: types in order from `offset`, chaser per type. */
export function head(types: ChannelType[], offset: number, chasers: Partial<Record<ChannelType, ChannelChaserConfig>>, beamId?: string): Channel[] {
  return types.map((t, i) => channel(t, offset + i, chasers[t] ?? at(0), { beamId }));
}

// ── Fixtures ────────────────────────────────────

/** Placement of a fixture. */
export interface Place {
  x: number;
  y: number;
  /** Height (normalized like x). */
  z?: number;
  rotation?: number;
  tiltX?: number;
  rollZ?: number;
}

/** A fixture with `channels` at `address` (1-based, absolute). */
export function fixture(id: string, address: number, p: Place, channels: Channel[], beams?: Beam[]): Fixture {
  const f = new Fixture(id, channels, address);
  f.name = id;
  f.fixturePosition = { x: p.x, y: p.y };
  f.rotation = p.rotation ?? 0;
  f.positionZ = p.z ?? 0;
  f.tiltX = p.tiltX ?? 0;
  f.rollZ = p.rollZ ?? 0;
  if (beams) f.beams = beams;
  return f;
}

/** A single-head fixture of channel `types` (chaser per type, missing = 0). */
export function par(id: string, address: number, p: Place, types: ChannelType[], chasers: Partial<Record<ChannelType, ChannelChaserConfig>>): Fixture {
  return fixture(id, address, p, head(types, 0, chasers));
}

/**
 * A multi-head bar of `heads` pixels, `length` world units long, each head
 * `types` (chasers per type, or per head through a function).
 */
export function bar(
  id: string,
  address: number,
  p: Place,
  heads: number,
  length: number,
  types: ChannelType[],
  chasers: Partial<Record<ChannelType, ChannelChaserConfig>> | ((h: number) => Partial<Record<ChannelType, ChannelChaserConfig>>),
): Fixture {
  // localX is scaled by 2 × FIXTURE_RADIUS (36 px) in beamWorldPx.
  const pitch = heads > 1 ? (length * WORLD_WIDTH) / 36 / (heads - 1) : 0;
  const beams = Array.from({ length: heads }, (_, h) => new Beam(`px-${h}`, (h - (heads - 1) / 2) * pitch, 0));
  const channels = beams.flatMap((b, h) => head(types, h * types.length, typeof chasers === 'function' ? chasers(h) : chasers, b.id));
  return fixture(id, address, p, channels, beams);
}

/**
 * A moving head: DIMMER, PAN, PAN fine, TILT, TILT fine, RED, GREEN, BLUE
 * (16-bit pan/tilt) or DIMMER, PAN, TILT, RED, GREEN, BLUE (8-bit).
 */
export function movingHead(id: string, address: number, p: Place, fine: boolean, c: { pan: ChannelChaserConfig; tilt: ChannelChaserConfig; panFine?: ChannelChaserConfig; tiltFine?: ChannelChaserConfig; dimmer?: ChannelChaserConfig; color?: number[] }): Fixture {
  const rgb = c.color ?? [255, 255, 255];
  const channels: Channel[] = fine
    ? [
        channel('DIMMER', 0, c.dimmer ?? FULL()),
        channel('PAN', 1, c.pan, { fine: 2 }),
        fineChannel(2, c.panFine ?? at(0)),
        channel('TILT', 3, c.tilt, { fine: 4 }),
        fineChannel(4, c.tiltFine ?? at(0)),
        channel('RED', 5, at(rgb[0]!)),
        channel('GREEN', 6, at(rgb[1]!)),
        channel('BLUE', 7, at(rgb[2]!)),
      ]
    : [
        channel('DIMMER', 0, c.dimmer ?? FULL()),
        channel('PAN', 1, c.pan),
        channel('TILT', 2, c.tilt),
        channel('RED', 3, at(rgb[0]!)),
        channel('GREEN', 4, at(rgb[1]!)),
        channel('BLUE', 5, at(rgb[2]!)),
      ];
  return fixture(id, address, p, channels);
}

/** Channel count of a fixture's footprint (highest offset + 1). */
export function footprint(f: Fixture): number {
  return Math.max(0, ...f.channels.map(c => c.addressOffset + 1));
}

/**
 * Scale scenarios for the million-channel work: `Fixture` model objects for
 * up to 1,000,000 DMX channels as RGB pixel strips, one strip per universe
 * (170 pixels = 510 channels, starting at the universe's first address, so
 * no pixel straddles a universe boundary).
 *
 * Variants:
 * - `own-static`: every channel its own chaser config with its own static
 *   value ("every pixel individually programmed");
 * - `own-playing`: every channel its own playing chaser with its own step
 *   values;
 * - `shared`: one playing chaser config object shared by every channel
 *   (the "shared configs" case the packet builders group into one entry).
 *
 * Values are a deterministic hash of the channel index, so two builds are
 * identical. Today the packets cannot carry such a rig (64 KB frame limit of
 * `binary-encoder.ts`); once the packet format allows it, later waves feed
 * these fixtures through the real builders into the engine (golden frames
 * and benchmarks) without changing this generator.
 */
import type { Channel } from '~/utils/engine/core/channel';
import type { ChannelChaserConfig, ChannelType, SpeedConfig } from '~/utils/engine/types';
import { Beam } from '~/utils/engine/core/beam';
import { Fixture } from '~/utils/engine/core/fixture';
import { WORLD_WIDTH } from '~/utils/engine/constants';

// ── Constants ───────────────────────────────────

/** DMX channels per universe. */
export const UNIVERSE_SIZE = 512;
/** RGB pixels per strip (one strip per universe). */
export const PIXELS_PER_STRIP = 170;
/** Channels per pixel (RED, GREEN, BLUE). */
export const CHANNELS_PER_PIXEL = 3;
/** Channels used per universe. */
export const CHANNELS_PER_STRIP = PIXELS_PER_STRIP * CHANNELS_PER_PIXEL;
/** Largest supported scenario. */
export const MAX_SCALE_CHANNELS = 1_000_000;

/** Channel types of one pixel, in patch order. */
const PIXEL_TYPES: readonly ChannelType[] = ['RED', 'GREEN', 'BLUE'];

/** Step / fade timing of the playing variants (beats). */
const STEP: SpeedConfig = { mode: 'beat', timeMs: 1000, beatValue: 0.5, beatOffset: 0 };
const FADE: SpeedConfig = { mode: 'beat', timeMs: 1000, beatValue: 0.25, beatOffset: 0 };

// ── Values ──────────────────────────────────────

/** Scale variant (see the file header). */
export type ScaleVariant = 'own-static' | 'own-playing' | 'shared';

/** Deterministic byte of channel `index`, step `step` (integer hash). */
export function scaleValue(index: number, step = 0): number {
  let h = Math.imul(index + 1, 0x9e3779b1) ^ Math.imul(step + 1, 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h ^= h >>> 12;
  return (h >>> 0) & 0xff;
}

/** Steps of the playing variants. */
export const SCALE_STEPS = 4;

/** Own static chaser of channel `index`. */
function ownStatic(index: number): ChannelChaserConfig {
  return { stepValues: [scaleValue(index)], stepsCount: 1, activeEditStep: 0, isPlaying: false, stepDuration: { ...STEP }, fadeDuration: { ...FADE, beatValue: 0 } };
}

/** Own playing chaser of channel `index` (its own step values). */
function ownPlaying(index: number): ChannelChaserConfig {
  const stepValues = Array.from({ length: SCALE_STEPS }, (_, s) => scaleValue(index, s));
  return { stepValues, stepsCount: SCALE_STEPS, activeEditStep: 0, isPlaying: true, stepDuration: { ...STEP }, fadeDuration: { ...FADE } };
}

/** The one chaser of the `shared` variant. */
function sharedChaser(): ChannelChaserConfig {
  return { stepValues: [255, 0, 128, 64], stepsCount: SCALE_STEPS, activeEditStep: 0, isPlaying: true, stepDuration: { ...STEP }, fadeDuration: { ...FADE } };
}

// ── Fixtures ────────────────────────────────────

/** Options of `buildScaleFixtures`. */
export interface ScaleOptions {
  /** Total DMX channels (1 … MAX_SCALE_CHANNELS); the last pixel may be partial. */
  channels: number;
  variant: ScaleVariant;
}

/**
 * Pixel strips for `channels` channels: strip `u` (0-based) patched at
 * universe `u + 1`, laid out as horizontal rows across the stage.
 */
export function buildScaleFixtures({ channels, variant }: ScaleOptions): Fixture[] {
  if (!Number.isInteger(channels) || channels < 1 || channels > MAX_SCALE_CHANNELS) {
    throw new Error(`scale scenario: channels must be 1…${MAX_SCALE_CHANNELS}, got ${channels}`);
  }
  const strips = Math.ceil(channels / CHANNELS_PER_STRIP);
  const shared = variant === 'shared' ? sharedChaser() : null;
  const chaserOf = (index: number) => shared ?? (variant === 'own-static' ? ownStatic(index) : ownPlaying(index));
  const fixtures: Fixture[] = [];
  for (let u = 0; u < strips; u++) {
    const first = u * CHANNELS_PER_STRIP;
    const count = Math.min(CHANNELS_PER_STRIP, channels - first);
    const pixels = Math.ceil(count / CHANNELS_PER_PIXEL);
    // Full-width rows, 90 % of the stage; localX is scaled by 36 px in beamWorldPx.
    const pitch = (0.9 * WORLD_WIDTH) / 36 / (PIXELS_PER_STRIP - 1);
    const beams = Array.from({ length: pixels }, (_, p) => new Beam(`px-${p}`, (p - (PIXELS_PER_STRIP - 1) / 2) * pitch, 0));
    const list: Channel[] = [];
    for (let c = 0; c < count; c++) {
      const type = PIXEL_TYPES[c % CHANNELS_PER_PIXEL]!;
      list.push({
        type,
        addressOffset: c,
        role: 'COLOR',
        colorValue: '#FFFFFF',
        defaultValue: 0,
        beamId: beams[Math.floor(c / CHANNELS_PER_PIXEL)]!.id,
        chaserConfig: chaserOf(first + c),
      });
    }
    const f = new Fixture(`strip-${u + 1}`, list, u * UNIVERSE_SIZE + 1);
    f.name = `Strip ${u + 1}`;
    f.fixturePosition = { x: 0.5, y: (u + 0.5) / strips };
    f.beams = beams;
    fixtures.push(f);
  }
  return fixtures;
}

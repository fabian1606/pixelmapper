/**
 * Scale projects for the main-thread million-channel work: whole projects
 * (scene tree of `Fixture` objects) of up to 1,000,000 DMX channels in the
 * two shapes the store must handle:
 *
 * - `strips`: pixel strips of 170 RGB heads (510 channels, one universe
 *   each; `buildScaleFixtures` of scale-scenario.ts) — few fixtures, many
 *   channels each;
 * - `pixels`: one fixture per RGB pixel (3 channels) — the hard case with
 *   ~333k fixtures, 170 per universe.
 *
 * Every channel gets its own static chaser config (`own-static`, "every
 * pixel individually programmed"). Values are deterministic.
 */
import type { Channel } from '~/utils/engine/core/channel';
import type { ChannelType } from '~/utils/engine/types';
import { Beam } from '~/utils/engine/core/beam';
import { Fixture } from '~/utils/engine/core/fixture';
import { buildScaleFixtures, CHANNELS_PER_PIXEL, PIXELS_PER_STRIP, scaleValue, UNIVERSE_SIZE } from './scale-scenario';

// ── Constants ───────────────────────────────────

/** Channel types of one pixel, in patch order. */
const PIXEL_TYPES: readonly ChannelType[] = ['RED', 'GREEN', 'BLUE'];

/** Shape of a scale project (see the file header). */
export type ScaleShape = 'strips' | 'pixels';

// ── Builders ────────────────────────────────────

/**
 * Single-pixel RGB fixtures for `channels` channels (rounded down to whole
 * pixels): 170 pixels per universe, laid out on a grid of rows.
 */
export function buildPixelFixtures(channels: number): Fixture[] {
  const pixels = Math.floor(channels / CHANNELS_PER_PIXEL);
  const universes = Math.ceil(pixels / PIXELS_PER_STRIP);
  const fixtures: Fixture[] = new Array(pixels);
  for (let p = 0; p < pixels; p++) {
    const u = Math.floor(p / PIXELS_PER_STRIP);
    const i = p % PIXELS_PER_STRIP;
    const list: Channel[] = [];
    for (let c = 0; c < CHANNELS_PER_PIXEL; c++) {
      const index = p * CHANNELS_PER_PIXEL + c;
      list.push({
        type: PIXEL_TYPES[c]!,
        addressOffset: c,
        role: 'COLOR',
        colorValue: '#FFFFFF',
        defaultValue: 0,
        beamId: 'px',
        chaserConfig: {
          stepValues: [scaleValue(index)],
          stepsCount: 1,
          activeEditStep: 0,
          isPlaying: false,
          stepDuration: { mode: 'beat', timeMs: 1000, beatValue: 0.5, beatOffset: 0 },
          fadeDuration: { mode: 'beat', timeMs: 1000, beatValue: 0, beatOffset: 0 },
        },
      });
    }
    const f = new Fixture(`px-${p + 1}`, list, u * UNIVERSE_SIZE + i * CHANNELS_PER_PIXEL + 1);
    f.name = `Pixel ${p + 1}`;
    f.fixturePosition = { x: 0.05 + 0.9 * (i / (PIXELS_PER_STRIP - 1)), y: (u + 0.5) / universes };
    f.beams = [new Beam('px', 0, 0)];
    fixtures[p] = f;
  }
  return fixtures;
}

/** Fixtures of a scale project with `channels` channels in `shape`. */
export function buildScaleProject(shape: ScaleShape, channels: number): Fixture[] {
  return shape === 'strips' ? buildScaleFixtures({ channels, variant: 'own-static' }) : buildPixelFixtures(channels);
}

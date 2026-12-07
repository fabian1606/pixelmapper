/**
 * Benchmark rigs: grids of 10 × 17 RGB matrix fixtures (170 heads, one
 * universe each), built directly in the browser page so no huge payload
 * crosses the Playwright bridge.
 */

import type { FixtureData } from './fixture-builders';
import { FIXTURE_RADIUS, WORLD, rgbChannels } from './fixture-builders';

/** Columns × rows of one benchmark matrix (= 170 heads, 510 channels). */
export const BENCH_COLS = 10;
export const BENCH_ROWS = 17;
/** Heads per benchmark fixture. */
export const HEADS_PER_FIXTURE = BENCH_COLS * BENCH_ROWS;
/** World px per head. */
const CELL = 4.3;
/** Grid pitch of the fixtures in world px (body + gap). */
const PITCH_X = BENCH_COLS * CELL + 7;
const PITCH_Y = BENCH_ROWS * CELL + 12;

/** A benchmark rig: fixtures plus the world extent they cover. */
export interface BenchRig {
  fixtures: FixtureData[];
  heads: number;
  /** DMX buffer length (one universe per fixture). */
  channels: number;
  /** Covered area in world px: [minX, minY, maxX, maxY]. */
  extent: [number, number, number, number];
}

/** Builds a rig of at least `heads` heads as a near-square grid of matrices. */
export function buildBenchRig(heads: number): BenchRig {
  const count = Math.ceil(heads / HEADS_PER_FIXTURE);
  // Square overall footprint: cols · PITCH_X ≈ rows · PITCH_Y.
  const cols = Math.max(1, Math.ceil(Math.sqrt((count * PITCH_Y) / PITCH_X)));
  const rows = Math.ceil(count / cols);
  const x0 = WORLD / 2 - (cols * PITCH_X) / 2;
  const y0 = WORLD / 2 - (rows * PITCH_Y) / 2;
  const fixtures: FixtureData[] = [];
  for (let i = 0; i < count; i++) {
    const cx = x0 + (i % cols + 0.5) * PITCH_X;
    const cy = y0 + (Math.floor(i / cols) + 0.5) * PITCH_Y;
    const start = i * 512;
    const beams = [];
    for (let h = 0; h < HEADS_PER_FIXTURE; h++) {
      const c = h % BENCH_COLS;
      const r = Math.floor(h / BENCH_COLS);
      beams.push({
        id: String(h + 1),
        localX: (c + 0.5) / BENCH_COLS - 0.5,
        localY: (r + 0.5) / BENCH_ROWS - 0.5,
        colorChannels: rgbChannels(start + h * 3),
      });
    }
    fixtures.push({
      id: `m${i}`,
      name: `Matrix ${i + 1}`,
      worldX: cx / WORLD,
      worldY: cy / WORLD,
      width: (BENCH_COLS * CELL) / (2 * FIXTURE_RADIUS),
      height: (BENCH_ROWS * CELL) / (2 * FIXTURE_RADIUS),
      transform: [1, 0, 0, 1],
      depth: 0,
      svg: null,
      channelStart: start,
      beams,
    });
  }
  return {
    fixtures,
    heads: count * HEADS_PER_FIXTURE,
    channels: count * 512,
    extent: [x0, y0, x0 + cols * PITCH_X, y0 + rows * PITCH_Y],
  };
}

/** Cheap per-frame DMX animation: a moving ramp over all channels. */
export function animateDmx(buf: Uint8Array, frame: number): void {
  const shift = frame * 5;
  for (let i = 0; i < buf.length; i++) buf[i] = (i * 7 + shift) & 255;
}

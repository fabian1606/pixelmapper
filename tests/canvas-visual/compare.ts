/**
 * Pixel comparison of two capture directories (same file names): max
 * channel difference, counts above the tolerance and above 32, and an
 * amplified diff PNG per differing image.
 */

import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { decodePng, encodePng } from './png';

/** Comparison options. */
export interface CompareOptions {
  /** Per-pixel max channel difference that still counts as equal. */
  tol: number;
  /** Allowed number of pixels above `tol` per image before it fails. */
  maxPixels: number;
  /** Directory for diff PNGs. */
  outDir: string;
}

/** Result for one image. */
export interface ImageDiff {
  name: string;
  /** Largest channel difference over all pixels. */
  maxDiff: number;
  /** Pixels whose max channel diff > tol. */
  overTol: number;
  /** Pixels whose max channel diff > 32. */
  over32: number;
  failed: boolean;
  /** Set when the image is missing in one dir or the sizes differ. */
  error?: string;
}

/**
 * Diff image: the A image at 30 % as grey context, differing pixels in red
 * with the difference amplified ×8 (anything above tol fully saturated).
 */
function diffImage(a: Uint8Array, b: Uint8Array, width: number, height: number, tol: number): Uint8Array {
  const out = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const o = i * 4;
    const d = Math.max(Math.abs(a[o]! - b[o]!), Math.abs(a[o + 1]! - b[o + 1]!), Math.abs(a[o + 2]! - b[o + 2]!), Math.abs(a[o + 3]! - b[o + 3]!));
    const grey = Math.round(((a[o]! + a[o + 1]! + a[o + 2]!) / 3) * 0.3);
    if (d === 0) {
      out.set([grey, grey, grey, 255], o);
    } else {
      const amp = d > tol ? 255 : Math.min(255, 64 + d * 8);
      out.set([amp, d > tol ? 0 : grey, d > tol ? 0 : grey, 255], o);
    }
  }
  return out;
}

/** Compares all PNGs of `dirA` against `dirB`. */
export async function compareDirs(dirA: string, dirB: string, o: CompareOptions): Promise<ImageDiff[]> {
  const names = new Set([...readdirSync(dirA), ...readdirSync(dirB)].filter(n => n.endsWith('.png')));
  const results: ImageDiff[] = [];
  mkdirSync(o.outDir, { recursive: true });
  for (const name of [...names].sort()) {
    const pa = join(dirA, name);
    const pb = join(dirB, name);
    if (!existsSync(pa) || !existsSync(pb)) {
      results.push({ name, maxDiff: 255, overTol: -1, over32: -1, failed: true, error: `missing in ${existsSync(pa) ? 'B' : 'A'}` });
      continue;
    }
    const a = decodePng(new Uint8Array(await Bun.file(pa).arrayBuffer()));
    const b = decodePng(new Uint8Array(await Bun.file(pb).arrayBuffer()));
    if (a.width !== b.width || a.height !== b.height) {
      results.push({ name, maxDiff: 255, overTol: -1, over32: -1, failed: true, error: `size ${a.width}×${a.height} vs ${b.width}×${b.height}` });
      continue;
    }
    let maxDiff = 0;
    let overTol = 0;
    let over32 = 0;
    for (let i = 0; i < a.data.length; i += 4) {
      const d = Math.max(
        Math.abs(a.data[i]! - b.data[i]!), Math.abs(a.data[i + 1]! - b.data[i + 1]!),
        Math.abs(a.data[i + 2]! - b.data[i + 2]!), Math.abs(a.data[i + 3]! - b.data[i + 3]!),
      );
      if (d > maxDiff) maxDiff = d;
      if (d > o.tol) overTol++;
      if (d > 32) over32++;
    }
    if (maxDiff > 0) {
      await Bun.write(join(o.outDir, name), encodePng({ width: a.width, height: a.height, data: diffImage(a.data, b.data, a.width, a.height, o.tol) }));
    }
    results.push({ name, maxDiff, overTol, over32, failed: overTol > o.maxPixels });
  }
  return results;
}

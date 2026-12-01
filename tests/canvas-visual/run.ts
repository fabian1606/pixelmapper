/**
 * Canvas visual harness + frame-time benchmark for `rs-engine/canvas`
 * (femtovg on WebGL2), run in a real Chromium via Playwright. Opt-in only:
 * nothing here is picked up by `bunx vitest run`.
 *
 * Usage (from the repo root):
 *
 *   # Capture every scene as PNG (deterministic SwiftShader GL):
 *   bun tests/canvas-visual/run.ts capture --pkg rs-engine/canvas/pkg --out /tmp/after
 *     [--only name1,name2] [--gpu] [--headed] [--worker]
 *   (--worker: draw in a module worker on a transferred OffscreenCanvas via
 *   prepare_frame / dmx_input / render_prepared, like the engine worker)
 *
 *   # Compare two capture dirs (e.g. the committed baseline vs. a new capture):
 *   bun tests/canvas-visual/run.ts compare tests/canvas-visual/baseline /tmp/after
 *     [--tol 8] [--max-pixels 0] [--out /tmp/after-diff]
 *   → per image: max channel diff, #pixels > tol, #pixels > 32; amplified diff
 *     PNGs (red = above tol) in --out (default <dirB>-diff); exit 1 when any
 *     image has more than --max-pixels pixels above tol, or is missing.
 *
 *   # Frame-time benchmark on the real GPU (Metal via ANGLE):
 *   bun tests/canvas-visual/run.ts bench --pkg rs-engine/canvas/pkg
 *     [--sizes 1000,20000,100000,333000] [--frames 60] [--warmup 10]
 *     [--zoom 10] [--viewport 1280x800] [--raf] [--headed] [--swiftshader] [--out file.txt]
 *   → per size: sync_fixtures time once, then for (a) camera fit to all and
 *     (b) zoomed in (--zoom, a few hundred heads visible): median / p95 of
 *     draw() and of draw() + 1-px readPixels (forces the GPU to finish);
 *     --raf adds a requestAnimationFrame-paced fps run.
 *
 *   bun tests/canvas-visual/run.ts list    # scene names
 *
 * Browser: `playwright-core` is not a repo dependency. On first run it is
 * installed with `bun add` into ~/.cache/pixelmapper-canvas-visual/<version>
 * (override: CANVAS_VISUAL_CACHE), pinned to 1.65.1 (CANVAS_VISUAL_PLAYWRIGHT),
 * whose Chromium revision 1255 must be in ~/Library/Caches/ms-playwright
 * (else run `bunx playwright-core@1.65.1 install chromium chromium-headless-shell`).
 * Captures use `--use-angle=swiftshader --enable-unsafe-swiftshader` (CPU,
 * bit-reproducible); bench uses full Chromium new-headless with
 * `--use-angle=metal`. The GL renderer string is printed so you can see
 * which one you got.
 *
 * PNGs hold the raw WebGL drawing buffer (premultiplied RGBA, transparent
 * background), so comparisons are exact; viewers show them over a checkerboard.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { type BrowserMode, launchBrowser, openHarness, startServer } from './browser';
import { compareDirs } from './compare';
import { encodePng } from './png';
import { SCENES } from './scenes';

// ── Argument parsing ────────────────────────────────────────────────────────

/** Parsed `--key value` / `--flag` options and positional arguments. */
interface Args { positional: string[]; opts: Map<string, string | true> }

/** Splits argv into positionals and options (`--flag` without a value = true). */
function parseArgs(argv: string[]): Args {
  const positional: string[] = [];
  const opts = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('--')) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { opts.set(a.slice(2), next); i++; } else opts.set(a.slice(2), true);
    } else {
      positional.push(a);
    }
  }
  return { positional, opts };
}

/** String option with a default. */
function str(args: Args, key: string, fallback: string): string {
  const v = args.opts.get(key);
  return typeof v === 'string' ? v : fallback;
}

/** Numeric option with a default. */
function num(args: Args, key: string, fallback: number): number {
  const v = args.opts.get(key);
  return typeof v === 'string' ? Number(v) : fallback;
}

/** Default package dir (the AFTER build of `bun run build:wasm`). */
const DEFAULT_PKG = resolve(import.meta.dir, '../../rs-engine/canvas/pkg');

// ── capture ─────────────────────────────────────────────────────────────────

/** Draws every (or every `--only`) scene and writes `<name>.png` into `--out`. */
async function capture(args: Args): Promise<number> {
  const out = args.opts.get('out');
  if (typeof out !== 'string') { console.error('capture needs --out <dir>'); return 2; }
  const only = str(args, 'only', '').split(',').filter(Boolean);
  const names = SCENES.map(s => s.name).filter(n => only.length === 0 || only.includes(n));
  const mode: BrowserMode = args.opts.has('gpu') ? 'gpu' : 'swiftshader';
  mkdirSync(out, { recursive: true });
  const server = await startServer(str(args, 'pkg', DEFAULT_PKG));
  const browser = await launchBrowser(mode, args.opts.has('headed'));
  try {
    const page = await openHarness(browser, server);
    let renderer = '';
    for (const name of names) {
      // --worker: draw in a worker on an OffscreenCanvas through the split DMX path (the app's path).
      const fn = args.opts.has('worker') ? 'renderWorker' : 'render';
      const c = await page.evaluate(([f, n]) => (window as any).__harness[f](n), [fn, name]) as
        { width: number; height: number; renderer: string; rgbaBase64: string };
      renderer = c.renderer;
      const data = new Uint8Array(Buffer.from(c.rgbaBase64, 'base64'));
      await Bun.write(join(out, `${name}.png`), encodePng({ width: c.width, height: c.height, data }));
      console.log(`captured ${name} (${c.width}×${c.height})`);
    }
    console.log(`renderer: ${renderer}\n${names.length} scenes → ${resolve(out)}`);
    return 0;
  } finally {
    await browser.close();
    server.stop();
  }
}

// ── compare ─────────────────────────────────────────────────────────────────

/** Compares two capture dirs and prints a table; non-zero exit on failure. */
async function compare(args: Args): Promise<number> {
  const [a, b] = args.positional;
  if (!a || !b) { console.error('compare needs <dirA> <dirB>'); return 2; }
  const tol = num(args, 'tol', 8);
  const results = await compareDirs(a, b, { tol, maxPixels: num(args, 'max-pixels', 0), outDir: str(args, 'out', `${b.replace(/\/$/, '')}-diff`) });
  const w = Math.max(...results.map(r => r.name.length), 5);
  console.log(`${'image'.padEnd(w)}  maxDiff  >tol(${tol})    >32  status`);
  for (const r of results) {
    const status = r.error ?? (r.failed ? 'FAIL' : r.maxDiff === 0 ? 'identical' : 'ok');
    console.log(`${r.name.padEnd(w)}  ${String(r.maxDiff).padStart(7)}  ${String(r.overTol).padStart(8)}  ${String(r.over32).padStart(5)}  ${status}`);
  }
  const failed = results.filter(r => r.failed).length;
  console.log(`${results.length} images, ${results.filter(r => r.maxDiff === 0).length} identical, ${failed} failed`);
  return failed > 0 ? 1 : 0;
}

// ── bench ───────────────────────────────────────────────────────────────────

/** Timing stats returned by the page (ms). */
interface Stats { median: number; p95: number }
/** Per-camera bench result from the page. */
interface CameraResult { draw: Stats; drawSync: Stats; rafFps?: number; rafMedianMs?: number }
/** One size's bench result from the page. */
interface BenchResult {
  renderer: string; heads: number; fixtures: number; jsonMb: number; stringifyMs: number; syncMs: number;
  fitScale: number; fit: CameraResult; zoom: CameraResult;
}

/** Formats a millisecond value. */
const ms = (v: number) => v.toFixed(2).padStart(8);

/** Runs the benchmark for every size and prints / writes a table. */
async function bench(args: Args): Promise<number> {
  const sizes = str(args, 'sizes', '1000,20000,100000,333000').split(',').map(Number);
  const [vw, vh] = str(args, 'viewport', '1280x800').split('x').map(Number) as [number, number];
  const opts = {
    frames: num(args, 'frames', 60), warmup: num(args, 'warmup', 10), zoomScale: num(args, 'zoom', 10),
    width: vw, height: vh, raf: args.opts.has('raf'),
  };
  const mode: BrowserMode = args.opts.has('swiftshader') ? 'swiftshader' : 'gpu';
  const pkg = str(args, 'pkg', DEFAULT_PKG);
  const server = await startServer(pkg);
  const browser = await launchBrowser(mode, args.opts.has('headed'));
  const lines: string[] = [];
  try {
    const page = await openHarness(browser, server, { width: vw + 40, height: vh + 40 });
    const results: BenchResult[] = [];
    for (const heads of sizes) {
      const r = await page.evaluate(o => (window as any).__harness.bench(o), { ...opts, heads }) as BenchResult;
      results.push(r);
      console.log(`bench ${r.heads} heads done (sync ${r.syncMs.toFixed(0)} ms)`);
    }
    lines.push(`pkg: ${resolve(pkg)}`);
    lines.push(`renderer: ${results[0]?.renderer ?? '?'}  (mode ${mode}${args.opts.has('headed') ? ', headed' : ''})`);
    lines.push(`viewport ${vw}×${vh}, ${opts.frames} frames after ${opts.warmup} warm-up, zoom scale ${opts.zoomScale}; times in ms (median / p95)`);
    const rafHead = opts.raf ? '  rafFps' : '';
    lines.push(`   heads  fixt  json MB  stringify    sync  camera   draw med  draw p95  +sync med  +sync p95${rafHead}`);
    for (const r of results) {
      for (const [label, c] of [['fit', r.fit], ['zoom', r.zoom]] as const) {
        const first = label === 'fit';
        lines.push([
          (first ? String(r.heads) : '').padStart(8),
          (first ? String(r.fixtures) : '').padStart(5),
          (first ? r.jsonMb.toFixed(1) : '').padStart(8),
          first ? ms(r.stringifyMs) + '   ' : ''.padStart(11),
          first ? ms(r.syncMs) : ''.padStart(8),
          (label === 'fit' ? `fit@${r.fitScale.toFixed(2)}` : 'zoom').padEnd(8),
          ms(c.draw.median), '  ' + ms(c.draw.p95), '   ' + ms(c.drawSync.median), '   ' + ms(c.drawSync.p95),
          opts.raf ? (c.rafFps ?? 0).toFixed(1).padStart(8) : '',
        ].join(' '));
      }
    }
    const text = lines.join('\n');
    console.log(text);
    const out = args.opts.get('out');
    if (typeof out === 'string') writeFileSync(out, `${text}\n`);
    return 0;
  } finally {
    await browser.close();
    server.stop();
  }
}

// ── Entry ───────────────────────────────────────────────────────────────────

/** Dispatches the sub-command. */
async function main(): Promise<number> {
  const [cmd, ...rest] = Bun.argv.slice(2);
  const args = parseArgs(rest);
  switch (cmd) {
    case 'capture': return capture(args);
    case 'compare': return compare(args);
    case 'bench': return bench(args);
    case 'list': SCENES.forEach(s => console.log(s.name)); return 0;
    default:
      console.error('usage: bun tests/canvas-visual/run.ts <capture|compare|bench|list> … (see header of run.ts)');
      return 2;
  }
}

process.exit(await main());

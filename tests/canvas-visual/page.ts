/**
 * Browser side of the canvas harness (bundled by `run.ts` with `Bun.build`).
 * Loads one `rs-engine-canvas` wasm-pack package by URL and exposes
 * `window.__harness` for Playwright: draw a scene and return its pixels, or
 * run the frame-time benchmark.
 */

import { SCENES, buildScene } from './scenes';
import { animateDmx, buildBenchRig } from './bench-scenes';

// ── Package loading ─────────────────────────────────────────────────────────

/** The subset of the `WasmCanvas` API the harness drives (exists before and after the rewrite). */
interface WasmCanvasApi {
  init_gl(el: HTMLCanvasElement): void;
  set_world(w: number, h: number): void;
  set_viewport(w: number, h: number): void;
  set_camera(x: number, y: number, scale: number): void;
  set_face(id: number): void;
  set_always_labels(on: boolean): void;
  sync_fixtures(json: string): void;
  set_selected(ids: string[]): void;
  set_remote_selections(json: string): void;
  set_effect_focus(json: string): void;
  set_marquee(active: boolean, sx: number, sy: number, ex: number, ey: number): void;
  draw(dmx: Uint8Array, elapsedMs: number): void;
  free(): void;
}

/** The wasm-pack `--target web` module shape. */
interface CanvasModule {
  default: (opts: { module_or_path: string }) => Promise<unknown>;
  WasmCanvas: new () => WasmCanvasApi;
}

/** Loaded package (set by `load`). */
let mod: CanvasModule | null = null;
/** URL path of the loaded package (worker captures load it again). */
let loadedBase = '';

/** Imports and initializes the package served under `pkgBase` (URL path). */
async function load(pkgBase: string): Promise<void> {
  loadedBase = pkgBase;
  // Non-literal import: Bun leaves it alone, the browser resolves it at runtime.
  const url = `${pkgBase}/rs_engine_canvas.js`;
  mod = (await import(url)) as CanvasModule;
  await mod.default({ module_or_path: `${pkgBase}/rs_engine_canvas_bg.wasm` });
}

// ── Canvas lifecycle ────────────────────────────────────────────────────────

/** A fresh canvas element with its renderer and GL context. */
interface Surface { el: HTMLCanvasElement; wc: WasmCanvasApi; gl: WebGL2RenderingContext }

/** Creates a canvas element of the given size and a `WasmCanvas` bound to it (world 3000 × 3000). */
function createSurface(width: number, height: number): Surface {
  if (!mod) throw new Error('package not loaded');
  const el = document.createElement('canvas');
  el.width = width;
  el.height = height;
  el.style.width = `${width}px`;
  el.style.height = `${height}px`;
  document.body.appendChild(el);
  const wc = new mod.WasmCanvas();
  wc.init_gl(el);
  // Same context femtovg created (attributes are ignored on the second call).
  const gl = el.getContext('webgl2');
  if (!gl) throw new Error('no webgl2 context');
  wc.set_world(3000, 3000);
  wc.set_viewport(width, height);
  return { el, wc, gl };
}

/** Frees the renderer and drops the GL context (Chrome caps live contexts). */
function destroySurface(s: Surface): void {
  s.wc.free();
  s.gl.getExtension('WEBGL_lose_context')?.loseContext();
  s.el.remove();
}

/** Unmasked GL renderer string (e.g. SwiftShader vs. Apple GPU). */
function rendererName(gl: WebGL2RenderingContext): string {
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  return String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
}

/** Reads the default framebuffer as top-down RGBA rows (raw, premultiplied as drawn). */
function readRgba(gl: WebGL2RenderingContext, width: number, height: number): Uint8Array {
  const raw = new Uint8Array(width * height * 4);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, raw);
  // GL rows run bottom-up; flip to image order.
  const out = new Uint8Array(raw.length);
  const stride = width * 4;
  for (let y = 0; y < height; y++) out.set(raw.subarray((height - 1 - y) * stride, (height - y) * stride), y * stride);
  return out;
}

/** Base64 of a byte array (chunked to stay below argument limits). */
function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// ── Scene capture ───────────────────────────────────────────────────────────

/** Result of one scene capture. */
interface Capture { name: string; width: number; height: number; renderer: string; rgbaBase64: string }

/** Draws a scene (3 frames, warm font atlas) and returns the last frame's pixels. */
function render(name: string): Capture {
  const scene = SCENES.find(s => s.name === name);
  if (!scene) throw new Error(`unknown scene ${name}`);
  const b = buildScene(scene);
  const s = createSurface(b.width, b.height);
  try {
    const { wc } = s;
    wc.set_camera(b.camera.x, b.camera.y, b.camera.scale);
    wc.set_face(b.face);
    wc.set_always_labels(b.alwaysLabels);
    wc.sync_fixtures(b.fixturesJson);
    wc.set_selected(b.selected);
    wc.set_remote_selections(b.remoteJson);
    wc.set_effect_focus(b.effectFocusJson);
    wc.set_marquee(...b.marquee);
    for (let i = 0; i < 3; i++) wc.draw(b.dmx, b.elapsedMs);
    // Same task as the last draw: the drawing buffer is not preserved.
    const rgba = readRgba(s.gl, b.width, b.height);
    return { name, width: b.width, height: b.height, renderer: rendererName(s.gl), rgbaBase64: toBase64(rgba) };
  } finally {
    destroySurface(s);
  }
}

// ── Worker capture (the app's path) ─────────────────────────────────────────

/**
 * Module source of the capture worker: draws a scene into a transferred
 * OffscreenCanvas like the engine worker (prepare_frame → dmx_input →
 * render_prepared) and returns the raw pixels.
 */
function workerSource(base: string): string {
  return `
import init, { WasmCanvas } from '${base}/rs_engine_canvas.js';
self.onmessage = async (e) => {
  const d = e.data;
  try {
    await init({ module_or_path: '${base}/rs_engine_canvas_bg.wasm' });
    const wc = new WasmCanvas();
    wc.init_gl(d.offscreen);
    wc.set_world(3000, 3000);
    wc.set_viewport(d.width, d.height);
    wc.set_camera(d.camera.x, d.camera.y, d.camera.scale);
    wc.set_face(d.face);
    wc.set_always_labels(d.alwaysLabels);
    wc.sync_fixtures(d.fixturesJson);
    wc.set_selected(d.selected);
    wc.set_remote_selections(d.remoteJson);
    wc.set_effect_focus(d.effectFocusJson);
    wc.set_marquee(...d.marquee);
    for (let i = 0; i < 3; i++) {
      const r = wc.prepare_frame();
      if (r[1] > r[0]) wc.dmx_input(d.dmx.length).set(d.dmx.subarray(r[0], r[1]), r[0]);
      wc.render_prepared(d.elapsedMs);
    }
    const gl = d.offscreen.getContext('webgl2');
    const raw = new Uint8Array(d.width * d.height * 4);
    gl.readPixels(0, 0, d.width, d.height, gl.RGBA, gl.UNSIGNED_BYTE, raw);
    self.postMessage({ raw }, [raw.buffer]);
  } catch (err) {
    self.postMessage({ error: String(err) });
  }
};`;
}

/** Draws a scene in a worker on an OffscreenCanvas (split DMX path) and returns its pixels. */
async function renderWorker(name: string): Promise<Capture> {
  const scene = SCENES.find(s => s.name === name);
  if (!scene) throw new Error(`unknown scene ${name}`);
  const b = buildScene(scene);
  const el = document.createElement('canvas');
  el.width = b.width;
  el.height = b.height;
  const offscreen = el.transferControlToOffscreen();
  const url = URL.createObjectURL(new Blob([workerSource(location.origin + loadedBase)], { type: 'text/javascript' }));
  const worker = new Worker(url, { type: 'module' });
  try {
    const reply = await new Promise<{ raw?: Uint8Array; error?: string }>((resolve) => {
      worker.onmessage = e => resolve(e.data);
      worker.onerror = e => resolve({ error: String(e.message) });
      worker.postMessage({ ...b, offscreen }, [offscreen]);
    });
    if (!reply.raw) throw new Error(reply.error ?? 'worker capture failed');
    // GL rows run bottom-up; flip to image order.
    const out = new Uint8Array(reply.raw.length);
    const stride = b.width * 4;
    for (let y = 0; y < b.height; y++) out.set(reply.raw.subarray((b.height - 1 - y) * stride, (b.height - y) * stride), y * stride);
    return { name, width: b.width, height: b.height, renderer: 'worker', rgbaBase64: toBase64(out) };
  } finally {
    worker.terminate();
    URL.revokeObjectURL(url);
  }
}

// ── Benchmark ───────────────────────────────────────────────────────────────

/** Benchmark options (see `run.ts bench`). */
interface BenchOptions { heads: number; frames: number; warmup: number; zoomScale: number; width: number; height: number; raf: boolean }

/** Timing statistics in ms. */
interface Stats { median: number; p95: number }

/** Per-camera results. */
interface CameraResult { draw: Stats; drawSync: Stats; rafFps?: number; rafMedianMs?: number }

/** Median and 95th percentile of samples. */
function stats(samples: number[]): Stats {
  const s = [...samples].sort((a, b) => a - b);
  const at = (q: number) => s[Math.min(s.length - 1, Math.floor(q * (s.length - 1) + 0.5))]!;
  return { median: at(0.5), p95: at(0.95) };
}

/** Waits for the next animation frame and returns its timestamp. */
function nextFrame(): Promise<number> {
  return new Promise(resolve => requestAnimationFrame(resolve));
}

/** Measures draw() and draw() + 1-px readPixels (GPU sync) per frame, optionally rAF-paced fps. */
async function measure(s: Surface, dmx: Uint8Array, o: BenchOptions): Promise<CameraResult> {
  const px = new Uint8Array(4);
  let frame = 0;
  for (let i = 0; i < o.warmup; i++) {
    animateDmx(dmx, frame++);
    s.wc.draw(dmx, frame * 16);
    s.gl.readPixels(0, 0, 1, 1, s.gl.RGBA, s.gl.UNSIGNED_BYTE, px);
  }
  const draw: number[] = [];
  const drawSync: number[] = [];
  for (let i = 0; i < o.frames; i++) {
    animateDmx(dmx, frame++);
    // Let the previous frame's GPU work drain before timing draw() alone.
    s.gl.readPixels(0, 0, 1, 1, s.gl.RGBA, s.gl.UNSIGNED_BYTE, px);
    const t0 = performance.now();
    s.wc.draw(dmx, frame * 16);
    const t1 = performance.now();
    s.gl.readPixels(0, 0, 1, 1, s.gl.RGBA, s.gl.UNSIGNED_BYTE, px);
    const t2 = performance.now();
    draw.push(t1 - t0);
    drawSync.push(t2 - t0);
  }
  const result: CameraResult = { draw: stats(draw), drawSync: stats(drawSync) };
  if (o.raf) {
    // rAF-paced: one animate + draw per display frame, like the app's output tick.
    const stamps: number[] = [];
    // A few unrecorded frames first so the compositor settles into its cadence.
    for (let i = 0; i < 5; i++) await nextFrame();
    for (let i = 0; i < o.frames + 1; i++) {
      stamps.push(await nextFrame());
      animateDmx(dmx, frame++);
      s.wc.draw(dmx, frame * 16);
    }
    const intervals = stamps.slice(1).map((t, i) => t - stamps[i]!);
    result.rafMedianMs = stats(intervals).median;
    result.rafFps = (intervals.length * 1000) / (stamps[stamps.length - 1]! - stamps[0]!);
  }
  return result;
}

/** Runs the benchmark for one rig size: sync once, then fit-all and zoomed-in cameras. */
async function bench(o: BenchOptions) {
  const rig = buildBenchRig(o.heads);
  const s = createSurface(o.width, o.height);
  try {
    const t0 = performance.now();
    const json = JSON.stringify(rig.fixtures);
    const t1 = performance.now();
    s.wc.sync_fixtures(json);
    const t2 = performance.now();
    s.wc.set_selected([]);
    const dmx = new Uint8Array(rig.channels);
    const [minX, minY, maxX, maxY] = rig.extent;
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    // (a) Fit: whole rig visible with a 5 % margin.
    const fit = Math.min(o.width / (maxX - minX), o.height / (maxY - minY)) * 0.95;
    s.wc.set_camera(o.width / 2 - cx * fit, o.height / 2 - cy * fit, fit);
    const fitResult = await measure(s, dmx, o);
    // (b) Zoomed in on the centre: only a few hundred heads on screen.
    s.wc.set_camera(o.width / 2 - cx * o.zoomScale, o.height / 2 - cy * o.zoomScale, o.zoomScale);
    const zoomResult = await measure(s, dmx, o);
    return {
      renderer: rendererName(s.gl),
      heads: rig.heads,
      fixtures: rig.fixtures.length,
      jsonMb: json.length / 1e6,
      stringifyMs: t1 - t0,
      syncMs: t2 - t1,
      fitScale: fit,
      fit: fitResult,
      zoom: zoomResult,
    };
  } finally {
    destroySurface(s);
  }
}

// ── Exposed API ─────────────────────────────────────────────────────────────

/** Driven by Playwright from `run.ts`. */
(window as unknown as { __harness: unknown }).__harness = {
  load,
  render,
  renderWorker,
  bench,
  sceneNames: () => SCENES.map(s => s.name),
};

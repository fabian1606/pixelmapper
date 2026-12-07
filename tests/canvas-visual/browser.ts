/**
 * Browser plumbing of the canvas harness: a throwaway `Bun.serve` that
 * serves the bundled page plus one canvas package, and a Playwright
 * Chromium launcher. `playwright-core` is NOT a repo dependency: it is
 * installed once into a cache dir outside the repo, pinned to the version
 * whose browser revision is already in `~/Library/Caches/ms-playwright`.
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';

// ── playwright-core bootstrap ───────────────────────────────────────────────

/** playwright-core 1.65.1 ↔ chromium / chromium_headless_shell revision 1255. */
export const PLAYWRIGHT_VERSION = process.env.CANVAS_VISUAL_PLAYWRIGHT ?? '1.65.1';
/** Where playwright-core gets installed (outside the repo). */
export const PLAYWRIGHT_CACHE = process.env.CANVAS_VISUAL_CACHE ?? join(homedir(), '.cache', 'pixelmapper-canvas-visual', PLAYWRIGHT_VERSION);

/** Minimal slice of the Playwright API used here. */
export interface PwPage {
  goto(url: string): Promise<unknown>;
  evaluate<R, A>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R>;
  waitForFunction(fn: string): Promise<unknown>;
  on(event: 'console' | 'pageerror', cb: (m: { text?: () => string; message?: string }) => void): void;
}
/** Minimal browser handle. */
export interface PwBrowser { newPage(opts: Record<string, unknown>): Promise<PwPage>; close(): Promise<void> }

/** Imports playwright-core, installing it into the cache dir with `bun add` on first use. */
async function loadPlaywright(): Promise<{ chromium: { launch(opts: Record<string, unknown>): Promise<PwBrowser> } }> {
  const entry = join(PLAYWRIGHT_CACHE, 'node_modules', 'playwright-core', 'index.mjs');
  if (!existsSync(entry)) {
    console.log(`[canvas-visual] installing playwright-core@${PLAYWRIGHT_VERSION} into ${PLAYWRIGHT_CACHE}`);
    mkdirSync(PLAYWRIGHT_CACHE, { recursive: true });
    writeFileSync(join(PLAYWRIGHT_CACHE, 'package.json'), '{ "name": "canvas-visual-cache", "private": true }\n');
    const p = Bun.spawnSync(['bun', 'add', '--exact', `playwright-core@${PLAYWRIGHT_VERSION}`], { cwd: PLAYWRIGHT_CACHE, stdout: 'inherit', stderr: 'inherit' });
    if (p.exitCode !== 0) throw new Error('installing playwright-core failed');
  }
  return import(entry);
}

/** Browser modes: deterministic SwiftShader (captures) or the real GPU (bench). */
export type BrowserMode = 'swiftshader' | 'gpu';

/** Launches Chromium in the given mode. `headed` shows a window (real GPU if headless gets none). */
export async function launchBrowser(mode: BrowserMode, headed = false): Promise<PwBrowser> {
  const { chromium } = await loadPlaywright();
  const args = mode === 'swiftshader'
    ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--use-gl=angle']
    : ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--disable-gpu-sandbox'];
  // Full Chromium in new-headless mode keeps the GPU process; the headless
  // shell is fine for SwiftShader.
  return chromium.launch({ headless: !headed, channel: mode === 'gpu' ? 'chromium' : undefined, args });
}

// ── Static server ───────────────────────────────────────────────────────────

/** A running harness server. */
export interface HarnessServer { url: string; stop(): void }

/** Bundles `page.ts` for the browser. */
async function bundlePage(): Promise<string> {
  const result = await Bun.build({ entrypoints: [join(import.meta.dir, 'page.ts')], target: 'browser', format: 'esm' });
  if (!result.success) throw new Error(`bundling page.ts failed: ${result.logs.join('\n')}`);
  return result.outputs[0]!.text();
}

/** Serves `/` (page), `/page.js` (bundle) and `/pkg/<file>` (files of `pkgDir`) on a free port. */
export async function startServer(pkgDir: string): Promise<HarnessServer> {
  const dir = resolve(pkgDir);
  for (const f of ['rs_engine_canvas.js', 'rs_engine_canvas_bg.wasm']) {
    if (!existsSync(join(dir, f))) throw new Error(`${join(dir, f)} missing (wasm-pack --target web output expected)`);
  }
  const js = await bundlePage();
  const html = '<!doctype html><meta charset="utf-8"><title>canvas-visual</title>'
    + '<body style="margin:0;background:#000"><script type="module" src="/page.js"></script></body>';
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req: Request) {
      const path = new URL(req.url).pathname;
      if (path === '/') return new Response(html, { headers: { 'content-type': 'text/html' } });
      if (path === '/favicon.ico') return new Response(null, { status: 204 });
      if (path === '/page.js') return new Response(js, { headers: { 'content-type': 'text/javascript' } });
      if (path.startsWith('/pkg/')) {
        // Only plain file names inside the package dir.
        const file = join(dir, basename(path));
        if (!existsSync(file)) return new Response('not found', { status: 404 });
        const type = file.endsWith('.wasm') ? 'application/wasm' : 'text/javascript';
        return new Response(Bun.file(file), { headers: { 'content-type': type, 'cache-control': 'no-store' } });
      }
      return new Response('not found', { status: 404 });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

/** Opens the harness page and loads the package; console errors are forwarded. */
export async function openHarness(browser: PwBrowser, server: HarnessServer, viewport = { width: 1400, height: 1000 }): Promise<PwPage> {
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1 });
  page.on('pageerror', e => console.error('[page error]', e.message));
  page.on('console', m => console.log('[page]', m.text?.()));
  await page.goto(`${server.url}/`);
  await page.waitForFunction('window.__harness !== undefined');
  await page.evaluate(base => (window as any).__harness.load(base), '/pkg');
  return page;
}

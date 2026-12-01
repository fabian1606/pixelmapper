/**
 * Browser plumbing of the persistence harness: bundles `page.ts` (app code
 * through the `~/` alias) with `Bun.build`, serves it from a throwaway
 * `Bun.serve`, and launches headless Chromium via `playwright-core`.
 *
 * `playwright-core` is not a repo dependency: it is reused from (or
 * installed into) the same cache dir as `tests/canvas-visual/browser.ts`,
 * pinned to the version whose Chromium revision 1255 is in
 * `~/Library/Caches/ms-playwright`.
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { BunPlugin } from 'bun';

// ── playwright-core bootstrap ───────────────────────────────────────────────

/** playwright-core 1.65.1 ↔ chromium_headless_shell revision 1255. */
const PLAYWRIGHT_VERSION = process.env.CANVAS_VISUAL_PLAYWRIGHT ?? '1.65.1';
/** Shared install dir (outside the repo; same as the canvas harness). */
const PLAYWRIGHT_CACHE = process.env.CANVAS_VISUAL_CACHE ?? join(homedir(), '.cache', 'pixelmapper-canvas-visual', PLAYWRIGHT_VERSION);

/** Minimal slice of the Playwright page API used here. */
export interface PwPage {
  goto(url: string): Promise<unknown>;
  evaluate<R, A>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R>;
  waitForFunction(fn: string): Promise<unknown>;
  on(event: 'console' | 'pageerror', cb: (m: { text?: () => string; message?: string }) => void): void;
  close(): Promise<void>;
}
/** Minimal (persistent) browser context handle. */
export interface PwContext { newPage(): Promise<PwPage>; pages(): PwPage[]; close(): Promise<void> }
/** Chromium launcher slice. */
interface PwChromium { launchPersistentContext(dir: string, opts: Record<string, unknown>): Promise<PwContext> }

/** Imports playwright-core, installing it into the cache dir on first use. */
async function loadPlaywright(): Promise<{ chromium: PwChromium }> {
  const entry = join(PLAYWRIGHT_CACHE, 'node_modules', 'playwright-core', 'index.mjs');
  if (!existsSync(entry)) {
    console.log(`[persistence-browser] installing playwright-core@${PLAYWRIGHT_VERSION} into ${PLAYWRIGHT_CACHE}`);
    mkdirSync(PLAYWRIGHT_CACHE, { recursive: true });
    writeFileSync(join(PLAYWRIGHT_CACHE, 'package.json'), '{ "name": "canvas-visual-cache", "private": true }\n');
    const p = Bun.spawnSync(['bun', 'add', '--exact', `playwright-core@${PLAYWRIGHT_VERSION}`], { cwd: PLAYWRIGHT_CACHE, stdout: 'inherit', stderr: 'inherit' });
    if (p.exitCode !== 0) throw new Error('installing playwright-core failed');
  }
  return import(entry);
}

/** Chromium flags: big V8 heap, precise `performance.memory`. */
export const CHROMIUM_ARGS = [
  '--js-flags=--max-old-space-size=8192',
  '--enable-precise-memory-info',
];

/** A browser profile on disk plus its context. */
export interface Profile { context: PwContext; dir: string; close(): Promise<void> }

/**
 * Launches headless Chromium (headless shell) with a fresh on-disk profile.
 * A persistent context is used on purpose: Playwright's `newContext()` is
 * off-the-record, where Chromium keeps IndexedDB in memory, not on disk.
 */
export async function launchProfile(): Promise<Profile> {
  const { chromium } = await loadPlaywright();
  const dir = mkdtempSync(join(tmpdir(), 'pm-persistence-browser-'));
  const context = await chromium.launchPersistentContext(dir, { headless: true, args: CHROMIUM_ARGS, timeout: 120_000 });
  return {
    context,
    dir,
    close: async () => {
      await context.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// ── Bundling ────────────────────────────────────────────────────────────────

/** Repository root. */
const ROOT = resolve(import.meta.dir, '../..');

/** Resolves the Nuxt aliases `~/`, `@/` (→ `app/`) and `~~/`, `@@/` (→ root). */
const aliasPlugin: BunPlugin = {
  name: 'pixelmapper-aliases',
  setup(build) {
    build.onResolve({ filter: /^(~~|@@)\// }, args => ({ path: Bun.resolveSync(`./${args.path.slice(3)}`, ROOT) }));
    build.onResolve({ filter: /^(~|@)\// }, args => ({ path: Bun.resolveSync(`./app/${args.path.slice(2)}`, ROOT) }));
    build.onResolve({ filter: /^#platform$/ }, () => ({ path: join(ROOT, 'app/platform/web/index.ts') }));
  },
};

/** Bundles `page.ts` for the browser (production Vue build, no minification). */
async function bundlePage(): Promise<string> {
  const result = await Bun.build({
    entrypoints: [join(import.meta.dir, 'page.ts')],
    target: 'browser',
    format: 'esm',
    plugins: [aliasPlugin],
    define: {
      'process.env.NODE_ENV': '"production"',
      'import.meta.dev': 'false',
      '__VUE_OPTIONS_API__': 'false',
      '__VUE_PROD_DEVTOOLS__': 'false',
      '__VUE_PROD_HYDRATION_MISMATCH_DETAILS__': 'false',
    },
  });
  if (!result.success) throw new Error(`bundling page.ts failed:\n${result.logs.join('\n')}`);
  return result.outputs[0]!.text();
}

// ── Static server ───────────────────────────────────────────────────────────

/** A running harness server. */
export interface HarnessServer { url: string; stop(): void }

/** Serves `/` (empty page) and `/page.js` (the bundle) on a free port. */
export async function startServer(): Promise<HarnessServer> {
  const js = await bundlePage();
  const html = '<!doctype html><meta charset="utf-8"><title>persistence-browser</title>'
    + '<body><script type="module" src="/page.js"></script></body>';
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req: Request) {
      const path = new URL(req.url).pathname;
      if (path === '/') return new Response(html, { headers: { 'content-type': 'text/html' } });
      if (path === '/page.js') return new Response(js, { headers: { 'content-type': 'text/javascript' } });
      return new Response(null, { status: 404 });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

/** Opens the harness page in the profile's (first) tab. */
export async function openHarness(profile: Profile, server: HarnessServer): Promise<PwPage> {
  const page = profile.context.pages()[0] ?? await profile.context.newPage();
  page.on('pageerror', e => console.error('[page error]', e.message));
  page.on('console', m => console.log('[page]', m.text?.()));
  await page.goto(`${server.url}/`);
  await page.waitForFunction('window.__harness !== undefined');
  return page;
}

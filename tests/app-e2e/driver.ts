/**
 * Long-lived Playwright driver of the real editor (opt-in scale harness).
 *
 * Signs in against the stub backend (`stub-supabase.ts`), opens a project,
 * then runs scenario modules dropped into `<session>/cmd/*.ts` (see
 * `run-scenario.ts`): each exports `default async (ctx) => result` and gets
 * `{ page, browser, context, shot, log, base }`; the JSON result is written
 * to `<session>/<name>.out`. Long tasks and rAF timestamps are recorded from
 * the first page script on (`window.__lt`, `window.__raf`, see `measure.ts`).
 *
 * Setup (all opt-in, nothing runs in `vitest`):
 *   bun tests/app-e2e/stub-supabase.ts 3399
 *   SUPABASE_URL=http://127.0.0.1:3399 SUPABASE_KEY=stub bun run dev:nuxt --port 3310 --host 127.0.0.1
 *   bun tests/app-e2e/gen-scale.ts strips 1000000 /tmp/strips-1m.json
 *   curl "http://127.0.0.1:3399/__seed?id=00000000-0000-4000-8000-000001000000&file=/tmp/strips-1m.json"
 *   bun tests/app-e2e/driver.ts http://127.0.0.1:3310 /tmp/e2e-session 00000000-0000-4000-8000-000001000000
 * Stop it with `touch <session>/QUIT` (closes the browser).
 * PW_MODE=gpu uses the real GPU (Metal) instead of SwiftShader: with SwiftShader
 * the worker canvas draws hundreds of thousands of heads on the CPU and the
 * engine watchdog may respawn the worker, which distorts main-thread numbers.
 */
import { existsSync, mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const base = process.argv[2]!;
const dir = process.argv[3]!;
const openId = process.argv[4];
mkdirSync(join(dir, 'cmd'), { recursive: true });
mkdirSync(join(dir, 'done'), { recursive: true });

/** Timestamped log line. */
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 23), ...a);

// playwright-core from the canvas-visual harness cache (not a repo dependency).
const pw = await import(join(homedir(), '.cache/pixelmapper-canvas-visual/1.65.1/node_modules/playwright-core/index.mjs'));
const GPU = process.env.PW_MODE === 'gpu';
// PW_BROWSER=webkit drives Playwright's WebKit (the engine of the desktop app's
// WKWebView; install with `playwright-core install webkit`). No CDP there, so
// the `profile` scenario is Chromium-only.
const WEBKIT = process.env.PW_BROWSER === 'webkit';
const browser = WEBKIT
  ? await pw.webkit.launch({ headless: true })
  : await pw.chromium.launch({
      headless: true,
      channel: GPU ? 'chromium' : undefined,
      args: [
        ...(GPU ? ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'] : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--use-gl=angle']),
        '--js-flags=--max-old-space-size=8192',
      ],
    });
const context = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1 });

// WebKit drops `Secure` cookies on http://127.0.0.1 (the web build's SSR auth
// cookies, see nuxt.config.ts `useSsrCookies`): strip the flag in the harness
// so the stub sign-in survives navigation.
if (WEBKIT) {
  await context.addInitScript(() => {
    const desc = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie')!;
    Object.defineProperty(document, 'cookie', {
      get() { return desc.get!.call(document); },
      set(v: string) { desc.set!.call(document, v.replace(/;\s*secure/ig, '')); },
      configurable: true,
    });
  });
}

// Long-task + rAF probes, installed before any page script runs.
await context.addInitScript(() => {
  const w = window as unknown as { __lt: { t: number; d: number }[]; __raf: number[]; __ltApprox?: boolean };
  w.__lt = [];
  if (PerformanceObserver.supportedEntryTypes?.includes('longtask')) {
    new PerformanceObserver(l => { for (const e of l.getEntries()) w.__lt.push({ t: e.startTime, d: e.duration }); }).observe({ type: 'longtask', buffered: true });
  }
  else {
    // No longtask entries (WebKit ignores the type): approximate them by the
    // lateness of a 10 ms timer; a gap above 50 ms counts as a task of the gap's length.
    w.__ltApprox = true;
    let last = performance.now();
    setInterval(() => {
      const now = performance.now();
      if (now - last > 50) w.__lt.push({ t: last, d: now - last });
      last = now;
    }, 10);
  }
  w.__raf = [];
  const loop = (t: number) => {
    w.__raf.push(t);
    if (w.__raf.length > 20000) w.__raf.splice(0, 10000);
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
});

const page = await context.newPage();
page.on('console', (m: { type(): string; text(): string }) => {
  if (['error', 'warning'].includes(m.type()) && !m.text().includes('WebSocket')) log(`[console.${m.type()}]`, m.text().slice(0, 400));
});
page.on('pageerror', (e: Error) => log('[pageerror]', e.message));
page.on('crash', () => log('[crash] the page crashed (out of memory?)'));

/** Screenshot into the session dir. */
async function shot(name: string): Promise<string> {
  const p = join(dir, `${name}.png`);
  await page.screenshot({ path: p });
  return p;
}

// ── Sign in (stub backend: any e-mail / password) ───────────────────────────
await page.goto(`${base}/auth/login`, { timeout: 240000 });
for (let i = 0; i < 6; i++) {
  await page.waitForLoadState('networkidle', { timeout: 120000 }).catch(() => {});
  await page.waitForTimeout(1500);
  try {
    await page.fill('input[type=email]', 'e2e@example.test');
    await page.fill('input[type=password]', 'x');
    await page.click('button[type=submit]');
    await page.waitForURL((u: URL) => !u.pathname.startsWith('/auth'), { timeout: 20000 });
    break;
  }
  catch (e) { log('retry login', (e as Error).message.split('\n')[0]); }
}
log('signed in', page.url());
if (openId) await page.goto(`${base}/project/${openId}`, { timeout: 600000 });
log('ready', page.url());
writeFileSync(join(dir, 'READY'), page.url());

// ── Command loop ─────────────────────────────────────────────────────────────
let stop = false;
while (!stop) {
  for (const f of readdirSync(join(dir, 'cmd')).filter(f => f.endsWith('.ts')).sort()) {
    // A unique path per run: Bun caches modules by path.
    const moved = join(dir, 'done', `${Date.now()}-${f}`);
    renameSync(join(dir, 'cmd', f), moved);
    log('run', f);
    let out: unknown;
    try {
      const mod = await import(moved);
      out = await mod.default({ page, browser, context, shot, log, base });
    }
    catch (e) { out = { error: (e as Error).stack ?? String(e) }; }
    writeFileSync(join(dir, `${f.replace(/\.ts$/, '')}.out`), JSON.stringify(out, null, 1) ?? 'undefined');
  }
  if (existsSync(join(dir, 'QUIT'))) stop = true;
  await new Promise(r => setTimeout(r, 300));
}
await browser.close();
log('closed');

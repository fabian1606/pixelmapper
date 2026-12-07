/**
 * Compact cloud snapshot in a real browser (stub backend with request log).
 *
 * Expects the driver to have opened a strips project whose plain snapshot
 * JSON exceeds `SERVER_SNAPSHOT_MAX_BYTES` (e.g. `gen-scale.ts strips 250000`,
 * ~92 MB). Steps:
 * 1. a small edit (drag one strip) → waits for the server autosave
 *    (`save-snapshot`), reports request sizes, long tasks, sync status;
 * 2. a second browser context (no IndexedDB) signs in and opens the project
 *    from the server's compact snapshot + change tail: content hashes
 *    (`docContentHash`) and per-pixel values of the first / middle / last strip must match;
 * 3. a large edit (colour wheel on ~59 strips ≈ 10k pixels) → push size,
 *    then the second context must reach the same hash over pull.
 * Args: `STUB` (stub base URL, default http://127.0.0.1:3398).
 */
import { ENGINE } from '../measure';

/** In-page: content hash of the live project doc and spot values of strips first / middle / last. */
const STATE = `(async () => {
  const e = ${ENGINE};
  const { docContentHash } = await import('/_nuxt/utils/sync/snapshot-content-hash.ts');
  const fx = e.flatFixtures;
  const spot = [0, fx.length >> 1, fx.length - 1].map(i => ({ name: fx[i].name, values: fx[i].channels.slice(0, 6).map(c => c.chaserConfig.stepValues.join('/')) }));
  const t0 = performance.now();
  const hash = await docContentHash(e.captureProjectDoc());
  return { hash, hashMs: Math.round(performance.now() - t0), fixtures: fx.length, spot };
})()`;

/** In-page: text / title of the sync status control in the top bar. */
const SYNC_STATUS = `(() => {
  const els = [...document.querySelectorAll('button,[role=status],[title],[aria-label]')].filter(el => { const r = el.getBoundingClientRect(); return r.top < 60 && r.left > 900 && r.width > 0; });
  return els.map(el => (el.getAttribute('title') || el.getAttribute('aria-label') || el.textContent || '').trim()).filter(Boolean).slice(0, 6);
})()`;

export default async ({ page, browser, base, log }: any) => {
  const args = (globalThis as any).E2E_ARGS ?? {};
  const stub = args.STUB ?? 'http://127.0.0.1:3398';
  const requests = async (clear = false) => (await fetch(`${stub}/__requests${clear ? '?clear=1' : ''}`)).json() as Promise<{ path: string; reqBytes: number; resBytes: number; ms: number; at: string }[]>;
  const fnReqs = (rs: Awaited<ReturnType<typeof requests>>) => rs.filter(r => r.path.startsWith('/functions/')).map(r => ({ fn: r.path.slice(14), reqKB: Math.round(r.reqBytes / 1024), resKB: Math.round(r.resBytes / 1024), ms: r.ms }));
  const lts = (since: number) => page.evaluate((s: number) => (window as any).__lt.filter((x: any) => x.t >= s).map((x: any) => Math.round(x.d)), since);
  const now = () => page.evaluate(() => performance.now());
  const waitFor = async (pred: (rs: any[]) => boolean, ms: number) => { const end = Date.now() + ms; let rs: any[] = []; while (Date.now() < end) { rs = await requests(); if (pred(rs)) return rs; await page.waitForTimeout(1000); } return rs; };
  const out: Record<string, unknown> = { url: page.url() };
  const canvas = await page.evaluate(() => { const r = [...document.querySelectorAll('canvas')].map(c => c.getBoundingClientRect()).sort((a, b) => b.width * b.height - a.width * a.height)[0]!; return { x: r.left + r.width / 2, y: r.top + r.height / 2, h: r.height }; });
  const m = page.mouse;
  await page.waitForTimeout(5000);
  await requests(true);

  // ── 1. Small edit → server autosave ──
  let t = await now();
  await m.click(canvas.x, canvas.y);
  await page.waitForTimeout(500);
  await m.move(canvas.x, canvas.y); await m.down(); await m.move(canvas.x + 30, canvas.y, { steps: 10 }); await m.up();
  let rs = await waitFor(r => r.some(x => x.path.endsWith('/save-snapshot')), 90000);
  await page.waitForTimeout(3000);
  out.smallEdit = { requests: fnReqs(await requests(true)), longTasksMs: await lts(t), syncStatus: await page.evaluate(SYNC_STATUS) };
  out.stateA1 = await page.evaluate(STATE);
  log('small edit done', JSON.stringify(out.smallEdit).slice(0, 300));

  // ── 2. Second context: load from the server (compact snapshot + tail) ──
  const ctxB = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1 });
  const pageB = await ctxB.newPage();
  pageB.on('console', (msg: any) => { if (['error', 'warning'].includes(msg.type()) && !msg.text().includes('WebSocket')) log(`[B console.${msg.type()}]`, msg.text().slice(0, 300)); });
  await pageB.goto(`${base}/auth/login`, { timeout: 240000 });
  for (let i = 0; i < 6; i++) {
    await pageB.waitForTimeout(1500);
    try {
      await pageB.fill('input[type=email]', 'e2e@example.test');
      await pageB.fill('input[type=password]', 'x');
      await pageB.click('button[type=submit]');
      await pageB.waitForURL((u: URL) => !u.pathname.startsWith('/auth'), { timeout: 20000 });
      break;
    }
    catch { /* retry */ }
  }
  const tb = Date.now();
  await pageB.goto(page.url(), { timeout: 600000 });
  await pageB.waitForFunction(`(() => { const e = ${ENGINE}; return e && !e.projectLoading && e.flatFixtures.length > 0; })()`, null, { timeout: 600000, polling: 500 });
  out.loadB = { ms: Date.now() - tb, requests: fnReqs(await requests(true)) };
  await pageB.waitForTimeout(3000);
  out.stateB1 = await pageB.evaluate(STATE);
  out.equal1 = (out.stateA1 as any).hash === (out.stateB1 as any).hash && JSON.stringify((out.stateA1 as any).spot) === JSON.stringify((out.stateB1 as any).spot);

  // ── 3. Large edit in A: ~59 strips (≈ 10k pixels) via marquee + colour wheel ──
  const perStrip = canvas.h * 0.83 / ((out.stateA1 as any).fixtures);
  const half = perStrip * 29.5;
  await m.click(canvas.x - 250, canvas.y + canvas.h * 0.45);
  await m.move(canvas.x - 150, canvas.y - half); await m.down(); await m.move(canvas.x + 150, canvas.y + half, { steps: 8 }); await m.up();
  await page.waitForTimeout(1000);
  out.largeSelected = await page.evaluate(`${ENGINE}.selectedIds.size`);
  await page.evaluate(() => { const s = [...document.querySelectorAll('button svg')].find(x => (x.getAttribute('class') || '').includes('lucide-palette')); (s?.closest('button') as HTMLButtonElement | null)?.click(); });
  await page.waitForTimeout(2000);
  const wheel = await page.evaluate(() => { const el = [...document.querySelectorAll('div,canvas')].find(x => { const r = x.getBoundingClientRect(); return r.width > 120 && Math.abs(r.width - r.height) < 2 && /conic/.test(getComputedStyle(x).backgroundImage); }); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
  t = await now();
  if (wheel) await m.click(wheel.x + 50, wheel.y - 30);
  rs = await waitFor(r => r.some(x => x.path.endsWith('/push-change')), 60000);
  await page.waitForTimeout(3000);
  out.largeEdit = { wheel: !!wheel, requests: fnReqs(await requests()), longTasksMs: await lts(t) };
  out.stateA2 = await page.evaluate(STATE);

  // ── 4. B receives it over pull ──
  const tp = Date.now();
  let stateB2: any = null;
  while (Date.now() - tp < 180000) {
    await pageB.waitForTimeout(3000);
    stateB2 = await pageB.evaluate(STATE);
    if (stateB2.hash === (out.stateA2 as any).hash) break;
  }
  out.pullB = { ms: Date.now() - tp, requests: fnReqs(await requests(true)) };
  out.stateB2 = stateB2;
  out.equal2 = stateB2?.hash === (out.stateA2 as any).hash;
  out.syncStatusEnd = await page.evaluate(SYNC_STATUS);
  await ctxB.close();
  return out;
};

/**
 * Address grid (Raw view) and scene tree at scale: open / scroll / hover
 * costs plus CPU profiles of each (Chromium; `profile` needs CDP).
 *
 * - `grid-open`: switching the viewport to Raw (the grid is mounted hidden
 *   with the editor, `v-show`), worst long task + profile,
 * - `grid-scroll`: 20 jumps of the grid's scroll container from the top to
 *   the last universe, per-step busy time (until the next frame after the
 *   scroll was handled) + profile of the first jumps,
 * - `tree-open`: toggling the Fixtures panel open (it is closed first),
 * - `tree-hover`: canvas hover (set through the canvas-hover store, as the
 *   2D canvas does) on fixtures whose rows are off-screen, per-change busy
 *   time and tree rows mounted, with the tree open and closed + profile.
 *
 * Wall times include two frames (~33 ms at 60 Hz); compare open vs closed.
 * The driver caches scenario modules by path: copy this file to a new path
 * after editing it.
 *
 * Args (`run-scenario.ts ... KEY=value`): PROFILE=0 skips the CPU profiles.
 */
import { ENGINE, measure, profile } from '../measure';

/** Store expression of the canvas-hover store. */
const HOVER = '(document.querySelector(\'#__nuxt\')?.__vue_app__?.config.globalProperties.$pinia._s.get(\'canvas-hover\'))';

/** Callers reported in the profiles. */
const SUSPECTS = ['scrollIntoView', 'scrollRowIntoView', 'update', 'fillLabels', 'buildUniverseCells', 'syncStatic', 'measure', 'windowIndices',
  'buildSceneLayout', 'patchKeyedChildren', 'mountComponent', '(garbage collector)'];

/** Median of a list. */
const median = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1]! : 0; };

export default async ({ page, context }: any) => {
  const args = (globalThis as any).E2E_ARGS ?? {};
  const withProfile = args.PROFILE !== '0';
  const cdp = withProfile ? await context.newCDPSession(page) : null;
  if (cdp) {
    await cdp.send('Profiler.enable');
    await cdp.send('Profiler.setSamplingInterval', { interval: 500 });
  }
  const out: Record<string, unknown> = {};
  /** Profile when enabled, else long tasks only. */
  const run = (label: string, fn: () => Promise<unknown>, settle = 2500) =>
    cdp ? profile(cdp, page, label, fn, settle, SUSPECTS) : measure(page, label, fn, settle);

  // ── Grid open ────────────────────────────────────────────────────────────
  await page.getByText('2D', { exact: true }).first().click().catch(() => {});
  await page.waitForTimeout(1500);
  out.gridOpen = await run('grid-open', () => page.getByText('Raw', { exact: true }).click(), 3000);
  out.gridRows = await page.evaluate(() => document.querySelectorAll('[data-universe]').length);

  // ── Grid scroll: 20 jumps to the end ──────────────────────────────────────
  /** One jump: busy time until the frame after the scroll was handled. */
  const jump = (frac: number) => page.evaluate(async (f: number) => {
    const sc = document.querySelector('[data-universe]')!.closest('.overflow-y-auto') as HTMLElement;
    const t0 = performance.now();
    sc.scrollTop = f * (sc.scrollHeight - sc.clientHeight);
    // Scroll event → window → render (post-flush cell effect) → paint.
    await new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
    await new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
    return performance.now() - t0;
  }, frac);
  const steps: number[] = [];
  const t0 = await page.evaluate(() => performance.now());
  for (let i = 1; i <= 20; i++) {
    steps.push(Math.round(await jump(i / 20)));
    await page.waitForTimeout(250);
  }
  const lt = await page.evaluate((s: number) => (window as any).__lt.filter((x: any) => x.t >= s).map((x: any) => Math.round(x.d)), t0);
  out.gridScroll = { stepMs: steps, medianMs: median(steps), maxMs: Math.max(...steps), totalMs: steps.reduce((a, b) => a + b, 0), longTasks: lt };
  await jump(0);
  await page.waitForTimeout(500);
  if (cdp) out.gridScrollProfile = await run('grid-scroll', async () => { for (let i = 1; i <= 5; i++) await jump(i / 5); }, 1500);

  // ── Tree open (back to 2D, panel closed first) ───────────────────────────
  await page.getByText('2D', { exact: true }).first().click().catch(() => {});
  await page.waitForTimeout(1000);
  const toggle = page.locator('button[title="Scene Fixtures"]');
  const isOpen = () => page.evaluate(() => document.querySelector('[data-scene-node-id]') !== null);
  if (await isOpen()) { await toggle.click(); await page.waitForTimeout(1500); }
  out.treeOpen = await run('tree-open', () => toggle.click(), 2500);
  out.treeRows = await page.evaluate(() => document.querySelectorAll('[data-scene-node-id]').length);

  // ── Tree hover ─────────────────────────────────────────────────────────────
  const ids: string[] = await page.evaluate(`(() => { const f = ${ENGINE}.flatFixtures; const n = f.length; return Array.from({ length: 30 }, (_, i) => String(f[Math.floor((i * 7919) % n)].id)); })()`);
  /** Busy time of one hover change (until the frame after it was handled) and the tree rows it mounted. */
  const hover = (id: string | null) => page.evaluate(async ([expr, hid]: [string, string | null]) => {
    const store = (0, eval)(expr);
    let rows = 0;
    const mo = new MutationObserver((list) => {
      for (const m of list) for (const n of m.addedNodes) {
        if (!(n instanceof Element)) continue;
        if (n.matches('[data-scene-node-id]')) rows++;
        rows += n.querySelectorAll('[data-scene-node-id]').length;
      }
    });
    mo.observe(document.body, { childList: true, subtree: true });
    const t0 = performance.now();
    store.setHovered(hid);
    await new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
    await new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
    const ms = performance.now() - t0;
    mo.disconnect();
    return { ms, rows };
  }, [HOVER, id]);
  const hoverRun = async () => {
    const times: number[] = [];
    const rows: number[] = [];
    for (const id of ids) {
      const r = await hover(id);
      times.push(Math.round(r.ms));
      rows.push(r.rows);
      await page.waitForTimeout(80);
    }
    await hover(null);
    return { medianMs: median(times), maxMs: Math.max(...times), times, rowsMountedMedian: median(rows), rowsMounted: rows };
  };
  out.treeHoverOpen = await hoverRun();
  if (cdp) out.treeHoverProfile = await run('tree-hover', async () => { for (const id of ids.slice(0, 10)) await hover(id); await hover(null); }, 1000);
  await toggle.click();
  await page.waitForTimeout(1000);
  out.treeHoverClosed = await hoverRun();
  await toggle.click();
  await page.waitForTimeout(1500);
  return out;
};

/**
 * Measurement helpers of the scale scenarios (run inside `driver.ts`):
 * main-thread long tasks and rAF rate around an action (`measure`), CPU
 * profiles with self / inclusive time and caller chains (`profile`), and
 * the engine store expression for `page.evaluate`.
 */

/** Page expression of the engine store (Pinia). */
export const ENGINE = '(document.querySelector(\'#__nuxt\')?.__vue_app__?.config.globalProperties.$pinia._s.get(\'engine\'))';

/** Minimal Playwright page surface used here. */
type Page = {
  evaluate: (fn: unknown, arg?: unknown) => Promise<any>;
  waitForTimeout: (ms: number) => Promise<void>;
};

/** Main-thread stats of a window. */
export interface Measured {
  label: string;
  /** Wall time of the action itself. */
  actionMs: number;
  longTasks: number;
  ltMaxMs: number;
  ltTotalMs: number;
  rafFps: number;
  rafMaxGapMs: number;
  err?: string;
}

/** Runs `action`, waits `windowMs`, returns the long tasks / frames of that window. */
export async function measure(page: Page, label: string, action: () => Promise<unknown>, windowMs = 3000): Promise<Measured> {
  const t0 = await page.evaluate(() => performance.now());
  const wall0 = Date.now();
  let err: string | undefined;
  try { await action(); }
  catch (e) { err = (e as Error).message.split('\n')[0]; }
  const actionMs = Date.now() - wall0;
  await page.waitForTimeout(windowMs);
  const main = await page.evaluate((s: number) => {
    const w = window as unknown as { __lt: { t: number; d: number }[]; __raf: number[] };
    const lt = w.__lt.filter(x => x.t >= s);
    const raf = w.__raf.filter(t => t >= s);
    const gaps = raf.slice(1).map((t, i) => t - raf[i]!);
    const span = raf.length > 1 ? raf[raf.length - 1]! - raf[0]! : 0;
    return {
      longTasks: lt.length,
      ltMaxMs: Math.round(Math.max(0, ...lt.map(x => x.d))),
      ltTotalMs: Math.round(lt.reduce((a, x) => a + x.d, 0)),
      rafFps: span ? +((raf.length - 1) / span * 1000).toFixed(1) : 0,
      rafMaxGapMs: Math.round(Math.max(0, ...gaps)),
    };
  }, t0);
  return { label, actionMs, ...main, ...(err ? { err } : {}) };
}

/** CDP session surface used by `profile`. */
type Cdp = { send: (method: string, params?: unknown) => Promise<any> };

/**
 * CPU profile of an action (+ `settleMs`): top self and inclusive times, and
 * the caller chains (7 frames, framework frames dropped) of functions whose
 * name starts with one of `chainsFor`. Call `Profiler.enable` first.
 */
export async function profile(cdp: Cdp, page: Page, label: string, fn: () => Promise<unknown>, settleMs = 2500, chainsFor: string[] = []): Promise<Record<string, unknown>> {
  await cdp.send('Profiler.start');
  const t0 = await page.evaluate(() => performance.now());
  await fn();
  await page.waitForTimeout(settleMs);
  const { profile: p } = await cdp.send('Profiler.stop');
  const longTasks = await page.evaluate((s: number) => (window as unknown as { __lt: { t: number; d: number }[] }).__lt.filter(x => x.t >= s).map(x => Math.round(x.d)), t0);
  const byId = new Map<number, any>(p.nodes.map((n: any) => [n.id, n]));
  const parent = new Map<number, number>();
  for (const n of p.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  const key = (n: any) => `${n.callFrame.functionName || 'anon'} ${n.callFrame.url.split('/').slice(-1)[0].split('?')[0]}:${n.callFrame.lineNumber + 1}`;
  const self = new Map<string, number>();
  const incl = new Map<string, number>();
  const chains = new Map<string, number>();
  const dt = p.timeDeltas as number[];
  (p.samples as number[]).forEach((id, i) => {
    const ms = (dt[i + 1] ?? dt[i] ?? 0) / 1000;
    const path: string[] = [];
    for (let cur: number | undefined = id; cur !== undefined; cur = parent.get(cur)) path.push(key(byId.get(cur)));
    self.set(path[0]!, (self.get(path[0]!) ?? 0) + ms);
    for (const k of new Set(path)) incl.set(k, (incl.get(k) ?? 0) + ms);
    const hit = path.findIndex(k => chainsFor.some(c => k.startsWith(`${c} `)));
    if (hit >= 0) {
      const chain = path.slice(hit, hit + 7).filter(k => !/reactivity|runtime-core|runtime-dom/.test(k)).join(' < ');
      chains.set(chain, (chains.get(chain) ?? 0) + ms);
    }
  });
  const top = (m: Map<string, number>, n = 15) => [...m.entries()].filter(([k]) => !/^\((idle|program|root)\)/.test(k))
    .sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${k} ${v.toFixed(0)}`);
  return { label, longTasks, self: top(self), incl: top(incl), chains: top(chains, 10) };
}

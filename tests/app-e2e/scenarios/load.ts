/**
 * Waits until the opened project is loaded and quiet; reports load time,
 * long tasks so far and the JS heap. With `E2E_ASSERT=1` fails when the
 * project did not open (page crash, timeout).
 */
import { ENGINE } from '../measure';

export default async ({ page }: any) => {
  const t = Date.now();
  try {
    await page.waitForFunction(`(() => { const e = ${ENGINE}; return e && !e.projectLoading && e.flatFixtures.length > 0; })()`, null, { timeout: 900000, polling: 500 });
  }
  catch (e) {
    return { failed: true, error: `project did not open: ${(e as Error).message.split('\n')[0]}` };
  }
  const loadedAtMs = Math.round(await page.evaluate(() => performance.now()));
  // Quiet: 2 s without a long task above 200 ms.
  for (let i = 0; i < 240; i++) {
    const busy = await page.evaluate(() => { const now = performance.now(); return (window as any).__lt.filter((x: any) => x.t + x.d > now - 2000 && x.d > 200).length; });
    if (busy === 0) break;
    await page.waitForTimeout(500);
  }
  const info = await page.evaluate(`(() => { const e = ${ENGINE}; const lt = window.__lt; return { fixtures: e.flatFixtures.length, channels: e.getOutputBuffer().length, longTasks: lt.length, ltMax: Math.round(Math.max(0, ...lt.map(x => x.d))), heapMB: Math.round((performance.memory?.usedJSHeapSize ?? 0) / 1e6) }; })()`);
  return { waitedMs: Date.now() - t, loadedAtMs, ...info };
};

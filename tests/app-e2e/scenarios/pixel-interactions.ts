/**
 * Editor interactions on a single-pixel scale project (`gen-scale.ts pixels
 * <channels>`), each measured (longest main-thread task, rAF gaps) and —
 * with `PROFILE=1` — CPU-profiled (top self / inclusive times, caller chains
 * of the usual O(all fixtures) suspects). The tool of the "profile → remove
 * the full passes → re-measure" loop for many small fixtures.
 *
 * Coordinates fit the generated pixel projects at 1600×1000 (2D view, whole
 * project visible, project area ≈ (623, 186)–(1234, 860)): (928, 500) is a
 * pixel; the marquee from (1245, 560) (outside the project, so it starts a
 * marquee instead of a drag) to (925, 405) covers ~50k px² ≈ 10k pixels at
 * 83k fixtures (≈ 40k at 333k) and includes (928, 500); (560, 950) is empty
 * canvas (click = deselect); the colour panel is the palette icon of the
 * right bar (1577, 82), its wheel around (1400, 375).
 *
 * Args (`run-scenario.ts ... KEY=value`): `PROFILE` (0/1, default 0),
 * `ONLY` (comma list of step labels), `LIMIT_MS` (default 100: with
 * `E2E_ASSERT=1` single-fixture steps above it mark the result `failed`).
 */
import { ENGINE, measure, profile, type Measured } from '../measure';

/** Functions whose callers are reported in profiles (prefix of `name file:line`). */
const SUSPECTS = ['collectFlatFixtures', 'update', 'capture', 'encode', 'buildRows', 'diffChannels', 'note',
  'getSelectedFixtures', 'selectedLeafFixtures', 'computeLeaves', 'walk', 'fixturesByUniverse', '(garbage collector)'];

/** Steps whose cost must not depend on the project size (asserted against `LIMIT_MS`). */
const SINGLE = new Set(['click-select one', 'drag one', 'undo drag one', 'redo drag one', 'colour one', 'undo colour one',
  'rename one', 'undo rename', 'highlight one', 'delete one', 'undo delete one', 'open properties']);

export default async ({ page, context, shot }: any) => {
  const args = (globalThis as any).E2E_ARGS ?? {};
  const limit = Number(args.LIMIT_MS ?? 100);
  const doProfile = args.PROFILE === '1';
  const only = args.ONLY ? new Set(String(args.ONLY).split(',')) : null;
  const cdp = doProfile ? await context.newCDPSession(page) : null;
  if (cdp) {
    await cdp.send('Profiler.enable');
    await cdp.send('Profiler.setSamplingInterval', { interval: 500 });
  }
  const m = page.mouse;
  const rows: Record<string, unknown>[] = [];
  const drag = async (x0: number, y0: number, x1: number, y1: number, steps = 10) => {
    await m.move(x0, y0); await m.down(); await m.move(x1, y1, { steps }); await m.up();
  };
  const selected = () => page.evaluate(`${ENGINE}.selectedIds.size`);
  /** Runs one step: measured, optionally profiled; skipped when not in `ONLY` (setup still runs). */
  const step = async (label: string, action: () => Promise<unknown>, windowMs = 2500) => {
    let err: string | undefined;
    const fn = async () => { try { await action(); } catch (e) { err = (e as Error).message.split('\n')[0]; } };
    if (only && !only.has(label)) { await fn(); await page.waitForTimeout(windowMs); return; }
    if (cdp) {
      const p = await profile(cdp, page, label, fn, windowMs, SUSPECTS);
      const lt = p.longTasks as number[];
      rows.push({ ...p, ltMaxMs: Math.max(0, ...lt), selected: await selected(), ...(err ? { err } : {}) });
    }
    else {
      const r: Measured = await measure(page, label, fn, windowMs);
      rows.push({ ...r, selected: await selected(), ...(err ? { err } : {}) });
    }
  };
  const openColour = async () => { await m.click(1577, 82); await page.waitForTimeout(800); };
  const closePanel = async () => { await m.click(1577, 82); await page.waitForTimeout(500); };

  await page.keyboard.press('Escape');
  await m.click(560, 950);
  await page.waitForTimeout(1000);
  // ── One fixture ──
  await step('click-select one', () => m.click(928, 500));
  await step('open properties', () => openColour());
  await step('colour one', () => m.click(1400, 290));
  await step('undo colour one', () => page.keyboard.press('ControlOrMeta+z'));
  await closePanel();
  await step('drag one', () => drag(928, 500, 990, 500));
  await step('undo drag one', () => page.keyboard.press('ControlOrMeta+z'));
  await step('redo drag one', () => page.keyboard.press('ControlOrMeta+Shift+z'));
  await step('undo drag one', () => page.keyboard.press('ControlOrMeta+z'));
  await step('rename one', async () => {
    await m.click(928, 500);
    await page.keyboard.press('F2');
    await page.waitForTimeout(400);
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('Renamed');
    await page.keyboard.press('Enter');
  });
  await step('undo rename', () => page.keyboard.press('ControlOrMeta+z'));
  await step('highlight one', async () => {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    await m.click(928, 500, { button: 'right' });
    await page.waitForTimeout(400);
    await page.getByText('Highlight (Blink White)').click({ timeout: 5000 });
  });
  await page.keyboard.press('Escape');
  await step('autosave after edit', async () => { await m.click(928, 500); await drag(928, 500, 940, 500); }, 15000);
  await page.keyboard.press('ControlOrMeta+z');
  await page.waitForTimeout(1500);
  // ── Bulk ──
  await step('marquee', async () => { await m.click(560, 950); await drag(1245, 560, 925, 405); });
  await openColour();
  await step('colour selection', () => m.click(1400, 290));
  await step('undo colour selection', () => page.keyboard.press('ControlOrMeta+z'));
  await closePanel();
  await step('drag selection', () => drag(928, 500, 960, 520));
  await step('undo drag selection', () => page.keyboard.press('ControlOrMeta+z'));
  await step('group selection', () => page.keyboard.press('ControlOrMeta+g'));
  await step('undo group', () => page.keyboard.press('ControlOrMeta+z'));
  await step('select all', async () => { await m.click(928, 500); await page.keyboard.press('ControlOrMeta+a'); });
  await step('deselect', () => m.click(560, 950));
  // ── Delete one ──
  await step('delete one', async () => {
    await m.click(928, 500);
    await page.waitForTimeout(300);
    await page.keyboard.press('Backspace');
    await page.waitForTimeout(400);
    await page.getByRole('button', { name: 'Delete', exact: true }).click({ timeout: 5000 });
  });
  await step('undo delete one', () => page.keyboard.press('ControlOrMeta+z'));
  await shot('pixel-interactions-end').catch(() => {});
  const over = rows.filter(r => SINGLE.has(r.label as string) && (r.ltMaxMs as number) > limit).map(r => `${r.label} ${r.ltMaxMs} ms`);
  return { failed: process.env.E2E_ASSERT === '1' && over.length > 0, limitMs: limit, over, rows };
};

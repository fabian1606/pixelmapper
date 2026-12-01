/**
 * Common editor interactions on a scale project, each with the longest
 * main-thread task of its window (`measure`). Coordinates fit the generated
 * scale projects at 1600×1000 (2D view, everything visible): (928, 500) is
 * a strip body / pixel, the colour tab is the first tab of the right bar.
 *
 * Args (`run-scenario.ts ... KEY=value`): `LIMIT_MS` (default 100) — with
 * `E2E_ASSERT=1` in the driver's environment, any interaction whose longest
 * task exceeds it marks the result `failed`.
 */
import { ENGINE, measure, type Measured } from '../measure';

export default async ({ page, shot }: any) => {
  const args = (globalThis as any).E2E_ARGS ?? {};
  const limit = Number(args.LIMIT_MS ?? 100);
  const m = page.mouse;
  const rows: (Measured & { selected: number })[] = [];
  const drag = async (x0: number, y0: number, x1: number, y1: number, steps = 10) => {
    await m.move(x0, y0); await m.down(); await m.move(x1, y1, { steps }); await m.up();
  };
  const selected = () => page.evaluate(`${ENGINE}.selectedIds.size`);
  const step = async (label: string, fn: () => Promise<unknown>, windowMs = 2500) => {
    const r = await measure(page, label, fn, windowMs);
    rows.push({ ...r, selected: await selected() });
  };

  await page.keyboard.press('Escape');
  await m.click(560, 950);
  await page.waitForTimeout(1000);
  await step('click-select one', () => m.click(928, 500));
  await step('drag one', () => drag(928, 500, 990, 500));
  await step('undo', () => page.keyboard.press('ControlOrMeta+z'));
  await step('redo', () => page.keyboard.press('ControlOrMeta+Shift+z'));
  await step('marquee', async () => { await page.keyboard.press('Escape'); await drag(890, 300, 970, 381); });
  await step('select all', async () => { await m.click(928, 500); await page.keyboard.press('ControlOrMeta+a'); });
  await step('open colour panel (all)', () => m.click(1577, 82));
  await step('drag all', () => drag(928, 500, 960, 520));
  await step('undo drag all', () => page.keyboard.press('ControlOrMeta+z'));
  await step('group all', () => page.keyboard.press('ControlOrMeta+g'));
  await step('rename (F2)', async () => {
    await page.keyboard.press('F2');
    await page.waitForTimeout(400);
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('Big');
    await page.keyboard.press('Enter');
  });
  await step('ungroup', () => page.keyboard.press('ControlOrMeta+Shift+g'));
  await step('undo ungroup', () => page.keyboard.press('ControlOrMeta+z'));
  await step('undo rename', () => page.keyboard.press('ControlOrMeta+z'));
  await step('undo group', () => page.keyboard.press('ControlOrMeta+z'));
  await step('highlight (menu)', async () => {
    await page.keyboard.press('Escape');
    await m.click(928, 500);
    await m.click(928, 500, { button: 'right' });
    await page.waitForTimeout(400);
    await page.getByText('Highlight (Blink White)').click({ timeout: 5000 });
  });
  await step('delete one', async () => {
    await page.keyboard.press('Escape');
    await m.click(928, 500);
    await page.keyboard.press('Backspace');
    await page.waitForTimeout(400);
    await page.getByRole('button', { name: 'Delete', exact: true }).click({ timeout: 5000 });
  });
  await step('undo delete', () => page.keyboard.press('ControlOrMeta+z'));
  await shot('interactions-end');
  const over = rows.filter(r => r.ltMaxMs > limit).map(r => `${r.label} ${r.ltMaxMs} ms`);
  return { failed: process.env.E2E_ASSERT === '1' && over.length > 0, limitMs: limit, over, rows };
};

/**
 * Universe inspector dropdown vs the address grid (Raw view) on a small
 * project (40 universes, one RGB pixel each; seed it from
 * `gen-scale.ts strips 20400` cut to 3 channels per strip, or any project
 * with ≤ 64 universes). Choosing a universe scrolls the grid; the dropdown
 * then follows the rows the grid reports as visible ("snaps back") —
 * behaviour of the original, kept as is.
 *
 * Deterministic precondition (asserted with `E2E_ASSERT=1`): a grid of
 * ≤ 64 universes keeps every row mounted, so the IntersectionObserver
 * reports as before windowing. The landing universes are reported; on the
 * original commit (fc87fff) this session gave 1 / 4 / 5 / 3 (they depend on
 * smooth-scroll timing, so they are not asserted).
 */
import { ENGINE } from '../measure';

export default async ({ page }: any) => {
  await page.getByText('Raw', { exact: true }).click();
  await page.waitForTimeout(2000);
  const universes = await page.evaluate(`${ENGINE}.usedUniverses?.length ?? 0`);
  const rows = await page.evaluate(() => document.querySelectorAll('[data-universe]').length);
  const landed: string[] = [];
  for (const u of [1, 20, 40, 3]) {
    await page.locator('select').first().selectOption(String(u));
    await page.waitForTimeout(1500);
    landed.push(`${u}→${await page.evaluate(() => (document.querySelector('select') as HTMLSelectElement).value)}`);
  }
  const allMounted = universes > 64 || rows >= universes;
  return { failed: process.env.E2E_ASSERT === '1' && !allMounted, universes, mountedRows: rows, allMounted, landed };
};

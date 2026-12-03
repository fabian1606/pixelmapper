/**
 * Universe inspector dropdown vs the address grid (Raw view). Choosing a
 * universe scrolls the grid to it and the dropdown stays on the chosen
 * universe: rows the smooth scroll passes are not reported as visible
 * (`AddressGrid.scrollToUniverse`), and a universe the grid reports while the
 * user scrolls does not scroll the grid back (`UniverseInspector.vue`).
 *
 * Asserted with `E2E_ASSERT=1`: every choice lands on itself. (Up to and
 * including the first windowed versions the dropdown followed the passed
 * rows and re-targeted the scroll: 1 / 20 / 40 / 3 landed on 1 / 4 / 5 / 3
 * with 40 universes, and far off at 2,000.)
 */
import { ENGINE } from '../measure';

export default async ({ page }: any) => {
  await page.getByText('Raw', { exact: true }).click();
  await page.waitForTimeout(2000);
  const universes = await page.evaluate(`${ENGINE}.usedUniverses?.length ?? 0`);
  const rows = await page.evaluate(() => document.querySelectorAll('[data-universe]').length);
  const landed: string[] = [];
  for (const u of [1, Math.min(20, universes), universes, 3].filter(u => u >= 1)) {
    await page.locator('select').first().selectOption(String(u));
    await page.waitForTimeout(1500);
    landed.push(`${u}→${await page.evaluate(() => (document.querySelector('select') as HTMLSelectElement).value)}`);
  }
  const allLanded = landed.every(l => l.split('→')[0] === l.split('→')[1]);
  return { failed: process.env.E2E_ASSERT === '1' && !allLanded, universes, mountedRows: rows, allLanded, landed };
};

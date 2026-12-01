/**
 * CPU profiles of select / drag / undo (main thread): top self and
 * inclusive times plus caller chains of the usual suspects. The tool of the
 * "profile → fix the top entries → re-measure" loop at scale.
 */
import { profile } from '../measure';

/** Functions whose callers are reported (prefix of `name file:line`). */
const SUSPECTS = ['deepFreeze', 'getSelectedFixtures', 'selectedLeafFixtures', 'scrollIntoView', 'buildRows', 'diffChannels',
  'recomputeRequires', 'encode', 'update', 'sameDeps', 'fixtureView', 'capture', '(garbage collector)'];

export default async ({ page, context }: any) => {
  const cdp = await context.newCDPSession(page);
  await cdp.send('Profiler.enable');
  await cdp.send('Profiler.setSamplingInterval', { interval: 500 });
  const m = page.mouse;
  await page.keyboard.press('Escape');
  await m.click(560, 950);
  await page.waitForTimeout(1500);
  return [
    await profile(cdp, page, 'click-select', () => m.click(928, 500), 2500, SUSPECTS),
    await profile(cdp, page, 'drag', async () => { await m.move(928, 500); await m.down(); await m.move(990, 500, { steps: 10 }); await m.up(); }, 2500, SUSPECTS),
    await profile(cdp, page, 'undo', () => page.keyboard.press('ControlOrMeta+z'), 2500, SUSPECTS),
  ];
};

/**
 * CPU profiles of the per-command main-thread overhead on a strips scale
 * project (`gen-scale.ts strips 1000000`): click-select, master fader,
 * a one-pixel colour command and its undo, a drag, the autosave window after
 * it, a modifier add + strength slider + undo, and an effect add + undo.
 * Each step reports its long tasks and the top self / inclusive functions
 * (`profile`), so shared overhead (watchers, history, persistence) shows up
 * across steps. Run it in a `driver.ts` session (dev server for readable
 * names). Args: `ONLY` (comma list of step labels; setup still runs).
 */
import { ENGINE, profile } from '../measure';

/** Functions whose callers are reported (prefix of `name file:line`). */
const SUSPECTS = ['capture', 'prewarm', 'note', 'encode', 'serialize', 'stringify', 'put', 'flush', 'diff',
  'recomputeRequires', 'collectFlatFixtures', 'buildIntensityMap', '(garbage collector)'];

/** In-page module imports of the dev server (same instances as the app's). */
const IMPORTS = `
  const e = ${ENGINE};
  const { useHistory } = await import('/_nuxt/components/engine/composables/use-history.ts');
  const { SetChannelValuesCommand, createSnapshot } = await import('/_nuxt/components/engine/commands/set-channel-values-command.ts');
  const { SetModifiersCommand } = await import('/_nuxt/components/engine/commands/set-modifiers-command.ts');
  const { createModifier, cloneModifiers } = await import('/_nuxt/utils/engine/modifiers.ts');
  const { BUILTIN_BY_ALIAS } = await import('/_nuxt/utils/plugins/builtin-index.ts');
`;

export default async ({ page, context }: any) => {
  const args = (globalThis as any).E2E_ARGS ?? {};
  const only = args.ONLY ? new Set(String(args.ONLY).split(',')) : null;
  const cdp = await context.newCDPSession(page);
  await cdp.send('Profiler.enable');
  await cdp.send('Profiler.setSamplingInterval', { interval: 500 });
  const m = page.mouse;
  const rows: Record<string, unknown>[] = [];
  /** One profiled step (skipped but executed when not in `ONLY`). */
  const step = async (label: string, fn: () => Promise<unknown>, windowMs = 3000) => {
    if (only && !only.has(label)) { await fn(); await page.waitForTimeout(windowMs); return; }
    rows.push(await profile(cdp, page, label, fn, windowMs, SUSPECTS));
  };
  const run = (body: string) => page.evaluate(`(async () => { ${IMPORTS} ${body} })()`);
  const c = await page.evaluate(() => { const r = [...document.querySelectorAll('canvas')].map(x => x.getBoundingClientRect()).sort((a, b) => b.width * b.height - a.width * a.height)[0]!; return { x: r.left + r.width / 2, y: r.top + r.height / 2, h: r.height }; });
  await page.keyboard.press('Escape');
  await m.click(c.x - 250, c.y + c.h * 0.45);
  await page.waitForTimeout(3000);

  await step('click-select strip', () => m.click(c.x, c.y));
  await step('master 50%', () => run('e.setMasterLevel(0.5);'));
  await step('master 40%', () => run('e.setMasterLevel(0.4);'));
  await step('master 100%', () => run('e.setMasterLevel(1);'));
  await step('colour 1 pixel (command)', () => run(`
    const f = e.flatFixtures[Math.floor(e.flatFixtures.length / 2)]; const ch = f.channels[0];
    const before = createSnapshot(ch); const after = { ...createSnapshot(ch), chaserConfig: { ...before.chaserConfig, stepValues: [77] } };
    useHistory().execute(new SetChannelValuesCommand(new Map([[{ fixture: f, channelIndex: 0 }, { before, after }]]), 'e2e colour'));`));
  await step('undo colour', () => page.keyboard.press('ControlOrMeta+z'));
  await step('drag strip', async () => { await m.move(c.x, c.y); await m.down(); await m.move(c.x + 40, c.y, { steps: 10 }); await m.up(); });
  await step('autosave window', () => page.waitForTimeout(1), 14000);
  await step('undo drag', () => page.keyboard.press('ControlOrMeta+z'));
  await step('add modifier (waveform, all)', () => run(`
    const hash = BUILTIN_BY_ALIAS['@pixelmapper/waveform'];
    const before = cloneModifiers(e.modifiers);
    useHistory().execute(new SetModifiersCommand(e.engine, before, [...before, createModifier(hash, { id: 'e2e-waveform' })], 'e2e add'));`), 5000);
  await step('strength slider (15 previews + commit)', () => run(`
    const before = cloneModifiers(e.modifiers); const mod = cloneModifiers(before).at(-1);
    for (let i = 1; i <= 15; i++) { mod.strength = 1 - i / 30; e.setModifierPreview(cloneModifiers([mod])[0]); await new Promise(r => setTimeout(r, 30)); }
    const after = cloneModifiers(before); after[after.length - 1] = cloneModifiers([mod])[0]; e.setModifierPreview(null);
    useHistory().execute(new SetModifiersCommand(e.engine, before, after, 'e2e strength'));`));
  await step('undo slider', () => page.keyboard.press('ControlOrMeta+z'));
  await step('undo add modifier', () => page.keyboard.press('ControlOrMeta+z'));
  return { rows };
};

/**
 * Editor actions on a strips scale project at any window size (positions
 * from the layout: the canvas centre is the middle strip's handle, the
 * colour panel is the palette button, the wheel the conic-gradient
 * element). Each step reports its longest main-thread task (`measure`).
 * Also: preview interval p50 / p99 (engine output cadence as the page sees
 * it; the web build has no engine timing API), and the engine generation
 * (watchdog respawns bump it). Optional `MODS=1` first adds the waveform +
 * color-adjust modifiers on every strip and reports the preview cadence again.
 */
import { ENGINE, measure, type Measured } from '../measure';

/** In-page: preview intervals over `ms` (bufferRevision changes seen per rAF). */
const CADENCE = (ms: number) => `(async () => {
  const e = ${ENGINE}; let last = e.bufferRevision, lt = performance.now(); const gaps = []; const end = lt + ${ms};
  while (performance.now() < end) { await new Promise(r => requestAnimationFrame(r)); if (e.bufferRevision !== last) { const now = performance.now(); gaps.push(now - lt); lt = now; last = e.bufferRevision; } }
  gaps.sort((a, b) => a - b); const q = p => Math.round(gaps[Math.min(gaps.length - 1, Math.floor(p * gaps.length))] ?? -1);
  return { previewsPerS: +(gaps.length / (${ms} / 1000)).toFixed(1), p50Ms: q(0.5), p99Ms: q(0.99), maxMs: q(1), generation: e.engine.generation?.value ?? e.engine.generation };
})()`;

/** In-page: adds waveform (RGB) + color-adjust on every strip through SetModifiersCommand. */
const ADD_MODS = `(async () => {
  const e = ${ENGINE};
  const { useHistory } = await import('/_nuxt/components/engine/composables/use-history.ts');
  const { SetModifiersCommand } = await import('/_nuxt/components/engine/commands/set-modifiers-command.ts');
  const { createModifier, cloneModifiers } = await import('/_nuxt/utils/engine/modifiers.ts');
  const { BUILTIN_BY_ALIAS } = await import('/_nuxt/utils/plugins/builtin-index.ts');
  const { getManifest } = await import('/_nuxt/utils/plugins/plugin-store.ts');
  const mods = ['waveform', 'color-adjust'].map(name => { const hash = BUILTIN_BY_ALIAS['@pixelmapper/' + name]; const scalar = getManifest(hash)?.signatures[0] === 'scalar'; return createModifier(hash, { id: 'e2e-' + name, ...(scalar ? { targetChannels: ['RED', 'GREEN', 'BLUE'] } : {}) }); });
  const before = cloneModifiers(e.engine.modifiers.value ?? e.engine.modifiers ?? []);
  useHistory().execute(new SetModifiersCommand(e.engine, before, mods, 'e2e mods'));
  return (e.engine.modifiers.value ?? e.engine.modifiers).length;
})()`;

export default async ({ page }: any) => {
  const args = (globalThis as any).E2E_ARGS ?? {};
  const m = page.mouse;
  const rows: (Measured & { selected: number })[] = [];
  const selected = () => page.evaluate(`${ENGINE}.selectedIds.size`);
  const step = async (label: string, fn: () => Promise<unknown>, windowMs = 2500) => {
    const r = await measure(page, label, fn, windowMs);
    rows.push({ ...r, selected: await selected() });
  };
  const c = await page.evaluate(() => { const r = [...document.querySelectorAll('canvas')].map(x => x.getBoundingClientRect()).sort((a, b) => b.width * b.height - a.width * a.height)[0]!; return { x: r.left + r.width / 2, y: r.top + r.height / 2, h: r.height }; });
  const palette = () => page.evaluate(() => { const s = [...document.querySelectorAll('button svg')].find(x => (x.getAttribute('class') || '').includes('lucide-palette')); (s?.closest('button') as HTMLButtonElement | null)?.click(); });
  const wheel = () => page.evaluate(() => { const el = [...document.querySelectorAll('div,canvas')].find(x => { const r = x.getBoundingClientRect(); return r.width > 120 && Math.abs(r.width - r.height) < 2 && /conic/.test(getComputedStyle(x).backgroundImage); }); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
  const out: Record<string, unknown> = { idle: await page.evaluate(CADENCE(5000)) };
  if (args.MODS === '1') {
    out.addMods = await measure(page, 'add 2 modifiers', () => page.evaluate(ADD_MODS), 8000);
    await page.waitForTimeout(5000);
    out.mods = await page.evaluate(CADENCE(10000));
    return out;
  }
  await page.keyboard.press('Escape');
  await m.click(c.x - 250, c.y + c.h * 0.45);
  await page.waitForTimeout(1000);
  await step('click-select strip', () => m.click(c.x, c.y));
  await step('drag strip', async () => { await m.move(c.x, c.y); await m.down(); await m.move(c.x + 40, c.y, { steps: 10 }); await m.up(); });
  await step('undo', () => page.keyboard.press('ControlOrMeta+z'));
  await step('redo', () => page.keyboard.press('ControlOrMeta+Shift+z'));
  await step('undo 2', () => page.keyboard.press('ControlOrMeta+z'));
  await step('open colour panel', palette, 3000);
  const w = await wheel();
  await step('colour strip (wheel)', () => (w ? m.click(w.x + 50, w.y - 30) : Promise.reject(new Error('no wheel'))));
  await step('undo colour', () => page.keyboard.press('ControlOrMeta+z'));
  await step('close colour panel', palette);
  await step('open address grid (Raw)', () => page.getByText('Raw', { exact: true }).click(), 3000);
  await step('grid scroll to last universe', () => page.evaluate(async () => {
    const sc = [...document.querySelectorAll('*')].filter(el => el.scrollHeight > el.clientHeight + 500 && getComputedStyle(el).overflowY !== 'visible' && el.getBoundingClientRect().left > 300).sort((a, b) => b.scrollHeight - a.scrollHeight)[0]!;
    for (let i = 1; i <= 20; i++) { sc.scrollTop = sc.scrollHeight * i / 20; await new Promise(r => setTimeout(r, 50)); }
  }), 3000);
  await step('back to 2D', () => page.getByText('2D', { exact: true }).click(), 3000);
  out.rows = rows;
  out.end = await page.evaluate(CADENCE(5000));
  return out;
};

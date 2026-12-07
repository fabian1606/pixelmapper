/**
 * Persistence benchmark in a real browser (headless Chromium via
 * Playwright): old path (one `ProjectSnapshot`, one structured clone into
 * IndexedDB) vs. new path (snapshot docs of per-fixture fragments, chunked
 * IndexedDB store) on scale projects. Opt-in only; not part of vitest.
 *
 * Usage (from the repo root):
 *
 *   bun tests/persistence-browser/run.ts [--channels 1000000] [--shapes strips,pixels]
 *     [--paths old,new] [--out file.md]
 *
 * Every (shape, path) runs in its own fresh on-disk Chromium profile, so
 * IndexedDB really writes to disk and heaps do not influence each other.
 * Per phase: wall clock, longest main-thread block (max of `longtask`
 * entries and the own timing of synchronous calls), JS heap after the phase.
 */

import { writeFileSync } from 'node:fs';
import { CHROMIUM_ARGS, launchProfile, openHarness, startServer } from './browser';
import type { PhaseRow } from './measure';

// ── Arguments ───────────────────────────────────────────────────────────────

/** Value of `--key value`, or `fallback`. */
function opt(key: string, fallback: string): string {
  const i = Bun.argv.indexOf(`--${key}`);
  return i >= 0 && Bun.argv[i + 1] !== undefined ? Bun.argv[i + 1]! : fallback;
}

const CHANNELS = Number(opt('channels', '1000000'));
const SHAPES = opt('shapes', 'strips,pixels').split(',').filter(Boolean) as Array<'strips' | 'pixels'>;
const PATHS = opt('paths', 'old,new').split(',').filter(Boolean) as Array<'old' | 'new'>;
const OUT = opt('out', '');

// ── Formatting ──────────────────────────────────────────────────────────────

/** Result of one run as returned by the page. */
interface RunResult { rows: PhaseRow[]; peakHeapMb: number; userAgent: string; fixtures: number }

/** Integer milliseconds. */
const ms = (v: number) => `${Math.round(v)}`;

/** Markdown table of one run. */
function table(title: string, r: RunResult): string {
  const lines = [
    `### ${title}`,
    '',
    `${r.fixtures} fixtures; peak sampled JS heap ${Math.round(r.peakHeapMb)} MB`,
    '',
    '| phase | wall ms | longest block ms | heap after MB | note |',
    '|---|---:|---:|---:|---|',
  ];
  for (const row of r.rows) {
    lines.push(`| ${row.phase} | ${ms(row.ms)} | ${ms(row.block)} | ${row.heapMb === undefined ? '' : Math.round(row.heapMb)} | ${row.note ?? ''} |`);
  }
  return lines.join('\n');
}

// ── Main ────────────────────────────────────────────────────────────────────

/** Runs every (shape, path) in its own profile and prints / writes the tables. */
async function main(): Promise<void> {
  const server = await startServer();
  const sections: string[] = [];
  let userAgent = '';
  try {
    for (const shape of SHAPES) {
      for (const path of PATHS) {
        console.log(`── ${shape} ${CHANNELS} channels, ${path} path ──`);
        const profile = await launchProfile();
        try {
          const page = await openHarness(profile, server);
          const t = performance.now();
          const r = await page.evaluate(o => (window as any).__harness.run(o), { path, shape, channels: CHANNELS }) as RunResult;
          userAgent = r.userAgent;
          sections.push(table(`${shape}, ${CHANNELS.toLocaleString('en-US')} channels — ${path} path`, r));
          console.log(`done in ${((performance.now() - t) / 1000).toFixed(0)} s`);
        }
        catch (err) {
          // A crashed tab (e.g. out of memory) is a result too.
          sections.push(`### ${shape}, ${CHANNELS} channels — ${path} path\n\nRUN FAILED: ${String((err as Error)?.message ?? err)}`);
          console.error(err);
        }
        finally {
          await profile.close();
        }
      }
    }
  }
  finally {
    server.stop();
  }
  const text = [
    `Browser: ${userAgent} (Playwright headless shell, on-disk profile), flags: ${CHROMIUM_ARGS.join(' ')}`,
    '',
    ...sections.flatMap(s => [s, '']),
  ].join('\n');
  console.log(text);
  if (OUT) writeFileSync(OUT, text);
}

await main();

/**
 * Queues a scenario for a running `driver.ts` session and prints its result.
 * Usage: bun tests/app-e2e/run-scenario.ts <session-dir> <scenario.ts> [timeout-s] [KEY=value ...]
 * KEY=value pairs are passed to the scenario as `globalThis.E2E_ARGS`.
 * Exits with code 1 when the result is `{ error }` or has `failed: true`
 * (scenarios set it when `E2E_ASSERT=1` and a limit was exceeded).
 */
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

const [dir, file, timeoutArg, ...pairs] = process.argv.slice(2);
if (!dir || !file) {
  console.error('usage: run-scenario.ts <session-dir> <scenario.ts> [timeout-s] [KEY=value ...]');
  process.exit(2);
}
const name = `${basename(file, '.ts')}-${Date.now()}`;
const out = join(dir, `${name}.out`);
const args = Object.fromEntries(pairs.map(p => p.split('=') as [string, string]));
// A wrapper sets the arguments, then re-exports the scenario.
const wrapper = join(dir, `${name}.wrapper.ts`);
writeFileSync(wrapper, `(globalThis as any).E2E_ARGS = ${JSON.stringify(args)};\nexport { default } from '${resolve(file)}';\n`);
copyFileSync(wrapper, join(dir, 'cmd', `${name}.ts`));
rmSync(wrapper);

const deadline = Date.now() + Number(timeoutArg ?? 600) * 1000;
while (!existsSync(out)) {
  if (Date.now() > deadline) { console.error('timeout'); process.exit(1); }
  await Bun.sleep(500);
}
const text = readFileSync(out, 'utf8');
console.log(text);
const result = JSON.parse(text) as { error?: string; failed?: boolean };
process.exit(result && (result.error || result.failed) ? 1 : 0);

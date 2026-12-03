#!/usr/bin/env bun
/**
 * `bun run dev`: builds the WASM engine (if stale) and the extensions, then
 * runs the dev processes side by side with `concurrently`.
 *
 *   bun run dev              # Nuxt, WASM watchers, pmnet-bridge, plugin watcher, AI backend
 *   bun run dev --simulate   # + the Art-Net 4 simulator (artnet4-node-simulator/main.ts, page on :4100);
 *                            #   the bridge then polls only the simulator
 */

// ── Processes ──────────────────────────────────────────────────────────────

/** One process of the dev run. */
export interface DevProcess {
  name: string;
  color: string;
  command: string;
}

/** The dev processes; `simulate` adds the simulator and points the bridge at it. */
export function devProcesses(simulate: boolean): DevProcess[] {
  const processes: DevProcess[] = [
    { name: 'nuxt', color: 'cyan', command: 'nuxt dev' },
    { name: 'canvas', color: 'yellow', command: 'cargo watch --postpone -C rs-engine/canvas -s \'wasm-pack build --target web --out-dir pkg\'' },
    { name: 'core', color: 'green', command: 'cargo watch --postpone -C rs-engine/core -s \'wasm-pack build --target web --out-dir pkg\'' },
    { name: 'pmnet-bridge', color: 'magenta', command: `bun run scripts/start-pmnet-bridge.ts${simulate ? ' --simulate' : ''}` },
    { name: 'plugins', color: 'blue', command: 'bun run scripts/build-plugins.ts --watch' },
    { name: 'ai-backend', color: 'red', command: 'bun run scripts/start-ai-backend.ts' },
  ];
  if (simulate) processes.push({ name: 'simulator', color: 'white', command: 'bun run artnet4-node-simulator/main.ts' });
  return processes;
}

/** `concurrently` arguments for a process list. */
export function concurrentlyArgs(processes: DevProcess[]): string[] {
  return [
    '-n', processes.map(p => p.name).join(','),
    '-c', processes.map(p => p.color).join(','),
    ...processes.map(p => p.command),
  ];
}

// ── Main ───────────────────────────────────────────────────────────────────

/** Runs a setup step; exits when it fails. */
async function step(command: string[]): Promise<void> {
  const proc = Bun.spawn(command, { stdio: ['inherit', 'inherit', 'inherit'] });
  const code = await proc.exited;
  if (code !== 0) process.exit(code);
}

/** Builds, then runs all dev processes until Ctrl-C. */
async function main(): Promise<void> {
  const simulate = process.argv.includes('--simulate');
  await step(['bun', 'run', 'ensure:wasm']);
  await step(['bun', 'run', 'build:extensions']);
  const child = Bun.spawn(['concurrently', ...concurrentlyArgs(devProcesses(simulate))], {
    stdio: ['inherit', 'inherit', 'inherit'],
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => child.kill(signal));
  }
  process.exit(await child.exited);
}

if (import.meta.main) await main();

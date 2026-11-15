#!/usr/bin/env bun
/**
 * `bun run dev:tauri`: the desktop app against the Nuxt dev server (`tauri dev`).
 *
 *   bun run dev:tauri              # plain `tauri dev`; further arguments go to it
 *   bun run dev:tauri --simulate   # + the Art-Net 4 simulator (artnet4-node-simulator/main.ts, page on :4100);
 *                                  #   the built-in bridge then polls only the simulator
 *
 * The built-in bridge reads `PIXELMAPPER_ARTNET_SIMULATOR` (debug builds only,
 * `src-tauri/src/artnet.rs`); `tauri dev` passes the environment on to the app.
 */
import { SIMULATOR_ADDRESS } from './start-pmnet-bridge';

/** Env var the built-in bridge reads in debug builds. */
export const SIMULATOR_ENV = 'PIXELMAPPER_ARTNET_SIMULATOR';

/** Command line of the run: `tauri dev`, or `concurrently` with the simulator next to it. */
export function devTauriCommand(args: string[]): { command: string[]; env: Record<string, string> } {
  const simulate = args.includes('--simulate');
  const rest = args.filter(a => a !== '--simulate');
  if (!simulate) return { command: ['tauri', 'dev', ...rest], env: {} };
  return {
    command: ['concurrently', '-k', '-n', 'tauri,simulator', '-c', 'cyan,white',
      ['tauri dev', ...rest].join(' '), 'bun run artnet4-node-simulator/main.ts'],
    env: { [SIMULATOR_ENV]: SIMULATOR_ADDRESS },
  };
}

/** Runs until the app (or Ctrl-C) ends it. */
async function main(): Promise<void> {
  const { command, env } = devTauriCommand(process.argv.slice(2));
  const child = Bun.spawn(command, { stdio: ['inherit', 'inherit', 'inherit'], env: { ...process.env, ...env } });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => child.kill(signal));
  }
  process.exit(await child.exited);
}

if (import.meta.main) await main();

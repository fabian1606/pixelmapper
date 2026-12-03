#!/usr/bin/env bun
/**
 * Starts the AI backend (`aiBackendService/`) for development, next to the
 * Nuxt dev server (`bun run dev`, `bun run dev:tauri`). It serves the AI
 * fixture import / "Verify with AI" endpoints the custom fixture editor calls.
 *
 * - Already running (its `/health` answers): prints a note and exits 0.
 * - Dependencies missing: runs `bun install` in `aiBackendService/` first.
 * - Missing `aiBackendService/.env`: prints a hint and exits 0, so
 *   `concurrently` keeps the other dev processes running.
 * SIGINT/SIGTERM are forwarded to the service.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// ── Constants ────────────────────────────────────────────────────────────────

/** Folder of the AI backend service. */
const SERVICE_DIR = fileURLToPath(new URL('../aiBackendService', import.meta.url));

/** Port of the service; matches `NUXT_PUBLIC_AI_BACKEND_URL` in `.env`. */
const AI_BACKEND_PORT = process.env.AI_BACKEND_PORT || '3001';

// ── Helpers ──────────────────────────────────────────────────────────────────

/** True when a service already answers `/health` on the port. */
async function isAlreadyRunning(): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${AI_BACKEND_PORT}/health`, { signal: AbortSignal.timeout(1_000) });
    return res.ok;
  } catch {
    return false;
  }
}

// ── Main ─────────────────────────────────────────────────────────────────────

/** Runs the AI backend until it exits. */
async function main(): Promise<void> {
  if (await isAlreadyRunning()) {
    console.log(`AI backend already running on port ${AI_BACKEND_PORT}, not starting a second one.`);
    process.exit(0);
  }
  if (!existsSync(`${SERVICE_DIR}/.env`)) {
    console.log('aiBackendService/.env missing (needs GOOGLE_API_KEY, optional MISTRAL_API_KEY): AI fixture import stays unavailable, everything else keeps running.');
    process.exit(0);
  }
  if (!existsSync(`${SERVICE_DIR}/node_modules`)) {
    console.log('Installing aiBackendService dependencies...');
    const install = Bun.spawn(['bun', 'install'], { cwd: SERVICE_DIR, stdio: ['inherit', 'inherit', 'inherit'] });
    if ((await install.exited) !== 0) {
      console.log('bun install failed in aiBackendService: AI fixture import stays unavailable.');
      process.exit(0);
    }
  }

  const child = Bun.spawn(['bun', 'run', 'index.ts'], {
    cwd: SERVICE_DIR,
    env: { ...process.env, PORT: AI_BACKEND_PORT },
    stdio: ['inherit', 'inherit', 'inherit'],
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => child.kill(signal));
  }
  const code = await child.exited;
  // Stopped by a signal (Ctrl-C, concurrently shutting down): not a failure.
  process.exit(child.signalCode ? 0 : code);
}

if (import.meta.main) await main();

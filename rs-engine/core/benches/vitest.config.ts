/**
 * Vitest config of the opt-in WASM render benchmark (`wasm-render.bench.test.ts`):
 * the app's config (aliases, engine package resolution) with only this
 * directory included. Run from the repo root:
 *   PM_WASM_BENCH=1 bunx vitest run --config rs-engine/core/benches/vitest.config.ts
 */
import { defineConfig } from 'vitest/config';
import base from '../../../vitest.config';

// Spread instead of mergeConfig: merging would append to the app's include list.
export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: ['rs-engine/core/benches/**/*.bench.test.ts'],
    environment: 'node',
    testTimeout: 1_800_000,
  },
});

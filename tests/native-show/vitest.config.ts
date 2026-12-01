/**
 * Vitest config of the opt-in native show generator (`gen-show.gen.test.ts`):
 * the app's config (aliases) with only this directory included. From the repo root:
 *   PM_SHOW_OUT=<dir> bunx vitest run --config tests/native-show/vitest.config.ts
 */
import { defineConfig } from 'vitest/config';
import base from '../../vitest.config';

// Spread instead of mergeConfig: merging would append to the app's include list.
export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: ['tests/native-show/**/*.gen.test.ts'],
    environment: 'node',
    testTimeout: 1_800_000,
  },
});

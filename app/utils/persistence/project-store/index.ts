import type { ProjectStore } from './types';
import { IndexedDbProjectStore } from './indexeddb-project-store';
import { InMemoryProjectStore } from './in-memory-project-store';
import { notify } from '~/composables/use-notifications';

/**
 * Entry point of the local project store (ADR 0004 D1, D12).
 *
 * `getProjectStore()` returns one shared `ProjectStore`: IndexedDB when it
 * can be opened, otherwise an in-memory fallback (data is then lost on
 * reload, which is logged as a warning).
 */

export type { LocalProjectMeta, NewOutboxEntry, OutboxEntry, ProjectStore, StoredSnapshot, StoredSyncMeta } from './types';
export { IndexedDbProjectStore } from './indexeddb-project-store';
export type { IndexedDbProjectStoreOptions } from './indexeddb-project-store';
export { InMemoryProjectStore, createInMemoryProjectStoreState } from './in-memory-project-store';
export type { InMemoryProjectStoreState } from './in-memory-project-store';
export { migrateLegacyWal, LEGACY_WAL_DB_NAME, LEGACY_WAL_STORE } from './legacy-wal-migration';
export type { LegacyWalMigrationResult } from './legacy-wal-migration';

let storePromise: Promise<ProjectStore> | null = null;

/** Probes IndexedDB and falls back to memory when it cannot be opened. */
async function createProjectStore(): Promise<ProjectStore> {
  const idbStore = new IndexedDbProjectStore();
  try {
    await idbStore.ready();
    return idbStore;
  }
  catch (err) {
    console.warn('[project-store] IndexedDB unavailable, using in-memory store (changes will not survive a reload)', err);
    warnStoreUnavailable(err);
    return new InMemoryProjectStore();
  }
}

/** True when the database on disk has a newer schema than this build opens. */
export function isNewerSchemaError(err: unknown): boolean {
  return (err as { name?: unknown } | null)?.name === 'VersionError';
}

/**
 * Tells the user that nothing is saved (the toast stays until dismissed).
 * Silent where IndexedDB does not exist at all (SSR, unit tests).
 */
function warnStoreUnavailable(err: unknown): void {
  if (typeof indexedDB === 'undefined') return;
  notify({
    variant: 'error',
    title: 'Projects are not saved on this device',
    description: isNewerSchemaError(err)
      ? 'The local project database was written by a newer version of Pixelmapper. Local projects are hidden and changes are lost on reload. Open the app in that newer version, or export the project to a file.'
      : 'The local project database could not be opened. Changes are lost on reload; export the project to a file to keep it.',
  }, 0);
}

/** Shared project store singleton. */
export function getProjectStore(): Promise<ProjectStore> {
  if (!storePromise) storePromise = createProjectStore();
  return storePromise;
}

/** Drops the singleton (tests only). */
export function resetProjectStoreForTests(): void {
  storePromise = null;
}

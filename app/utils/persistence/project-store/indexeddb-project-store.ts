import { DocChunker, docOfManifest, fragmentsOfChunks, type DocChunk, type DocManifest } from '~/utils/sync/snapshot-doc/doc-chunks';
import type { FixtureFragment } from '~/utils/sync/snapshot-doc/fixture-fragment';
import type { LocalProjectMeta, NewOutboxEntry, OutboxEntry, ProjectStore, StoredSnapshot, StoredSyncMeta } from './types';
import {
  ALL_STORES,
  BASE_STORE,
  CHUNK_STORE,
  COUNTER_STORE,
  META_STORE,
  OUTBOX_BY_ORDER,
  OUTBOX_BY_PROJECT_DEDUP,
  OUTBOX_BY_PROJECT_ORDER,
  OUTBOX_ORDER_COUNTER,
  OUTBOX_STORE,
  PROJECT_DB_NAME,
  WORKING_STORE,
  createDbOpener,
  requestToPromise,
  runTransaction,
} from './idb-helpers';

/**
 * IndexedDB implementation of `ProjectStore` (ADR 0004 D1, D12, §3.1).
 *
 * - Every write resolves only after its transaction committed.
 * - Multi-store changes (deleteProject, putBaseSnapshot + meta cursor,
 *   appendOutbox + order counter) run in ONE transaction, so they are atomic.
 * - The outbox `order` comes from a persisted counter, so ordering stays
 *   monotonic across reloads and store instances.
 * - Snapshots are stored as a manifest per project (base / working store)
 *   plus content-addressed fragment chunks shared by both (`doc-chunks.ts`):
 *   a write stores only chunks the project does not have yet and deletes
 *   chunks neither manifest references, in the same transaction.
 */

/** Record shape of the snapshot (manifest) object stores. */
interface SnapshotRecord {
  projectId: string;
  manifest: DocManifest;
  pmSync?: StoredSyncMeta;
}

/** Record shape of the chunk object store. */
interface ChunkRecord extends DocChunk {
  projectId: string;
}

/** A chunk read for a snapshot, with its parsed fragments. */
interface ReadChunk {
  chunk: ChunkRecord;
  fragments: FixtureFragment[];
}

/**
 * Chunks being read by the overlapping snapshot reads of one project
 * (`readLocalProject` reads working and base at once; they usually share
 * every chunk): each chunk is fetched and parsed once and both docs get the
 * same fragment objects, so a later write recognises them (`DocChunker`).
 */
interface SharedReads {
  /** Snapshot reads of the project in progress. */
  active: number;
  chunks: Map<string, Promise<ReadChunk | null>>;
}

/** Record shape of the counter object store. */
interface CounterRecord {
  name: string;
  value: number;
}

/** Options for `IndexedDbProjectStore`. */
export interface IndexedDbProjectStoreOptions {
  /** Database name (default `pixelmapper-projects`). */
  dbName?: string;
  /** IDBFactory to use (default: the global `indexedDB`, read lazily). */
  factory?: IDBFactory;
}

/** Key range matching every `[projectId, *]` key of a compound index. */
function projectRange(projectId: string): IDBKeyRange {
  return IDBKeyRange.bound([projectId, -Infinity], [projectId, Infinity]);
}

/** Key range matching every chunk key `[projectId, <string>]`. */
function chunkRange(projectId: string): IDBKeyRange {
  return IDBKeyRange.bound([projectId, ''], [projectId, []]);
}

export class IndexedDbProjectStore implements ProjectStore {
  private readonly opener: ReturnType<typeof createDbOpener>;
  /** Chunk encoders per project (keep the last chunks, so a write rebuilds only changed ones). */
  private readonly chunkers = new Map<string, DocChunker>();
  /** Chunks of the snapshot reads in progress, per project. */
  private readonly sharedReads = new Map<string, SharedReads>();

  constructor(options: IndexedDbProjectStoreOptions = {}) {
    const factory = options.factory;
    this.opener = createDbOpener(
      options.dbName ?? PROJECT_DB_NAME,
      () => factory ?? (typeof indexedDB === 'undefined' ? undefined : indexedDB),
    );
  }

  /** Opens the database; used by `getProjectStore()` to probe availability. */
  async ready(): Promise<void> {
    await this.opener.open();
  }

  /** Closes the underlying connection (tests). The next call reopens. */
  close(): void {
    this.opener.close();
  }

  // ── Project meta ───────────────────────────────────────────────────────────

  async listProjects(): Promise<LocalProjectMeta[]> {
    const db = await this.opener.open();
    return runTransaction(db, [META_STORE], 'readonly', tx =>
      requestToPromise(tx.objectStore(META_STORE).getAll() as IDBRequest<LocalProjectMeta[]>));
  }

  async getProject(id: string): Promise<LocalProjectMeta | null> {
    const db = await this.opener.open();
    const meta = await runTransaction(db, [META_STORE], 'readonly', tx =>
      requestToPromise(tx.objectStore(META_STORE).get(id) as IDBRequest<LocalProjectMeta | undefined>));
    return meta ?? null;
  }

  async putProject(meta: LocalProjectMeta): Promise<void> {
    const db = await this.opener.open();
    await runTransaction(db, [META_STORE], 'readwrite', (tx) => {
      tx.objectStore(META_STORE).put(meta);
    });
  }

  async deleteProject(id: string): Promise<void> {
    const db = await this.opener.open();
    this.chunkers.delete(id);
    await runTransaction(db, [META_STORE, BASE_STORE, WORKING_STORE, OUTBOX_STORE, CHUNK_STORE], 'readwrite', async (tx) => {
      tx.objectStore(META_STORE).delete(id);
      tx.objectStore(BASE_STORE).delete(id);
      tx.objectStore(WORKING_STORE).delete(id);
      tx.objectStore(CHUNK_STORE).delete(chunkRange(id));
      const outbox = tx.objectStore(OUTBOX_STORE);
      const keys = await requestToPromise(outbox.index(OUTBOX_BY_PROJECT_ORDER).getAllKeys(projectRange(id)));
      for (const key of keys) outbox.delete(key);
    });
  }

  // ── Snapshots ──────────────────────────────────────────────────────────────

  async getBaseSnapshot(id: string): Promise<StoredSnapshot | null> {
    return this.getSnapshot(BASE_STORE, id);
  }

  async putBaseSnapshot(id: string, snapshot: StoredSnapshot, serverCursor: number): Promise<void> {
    // Snapshot and cursor must never diverge, so both go into one transaction.
    await this.putSnapshot(BASE_STORE, id, snapshot, async (tx) => {
      const metaStore = tx.objectStore(META_STORE);
      const meta = await requestToPromise(metaStore.get(id) as IDBRequest<LocalProjectMeta | undefined>);
      if (meta) metaStore.put({ ...meta, serverCursor });
    });
  }

  async getWorkingSnapshot(id: string): Promise<StoredSnapshot | null> {
    return this.getSnapshot(WORKING_STORE, id);
  }

  async putWorkingSnapshot(id: string, snapshot: StoredSnapshot): Promise<void> {
    await this.putSnapshot(WORKING_STORE, id, snapshot);
  }

  /** Chunk encoder of a project. */
  private chunker(id: string): DocChunker {
    let chunker = this.chunkers.get(id);
    if (!chunker) {
      chunker = new DocChunker();
      this.chunkers.set(id, chunker);
    }
    return chunker;
  }

  /**
   * Writes the manifest of `snapshot` into `storeName`, the chunks the
   * project lacks, and deletes chunks neither manifest references, all in
   * one transaction (plus `extra`, e.g. the meta cursor).
   */
  private async putSnapshot(
    storeName: string,
    id: string,
    snapshot: StoredSnapshot,
    extra?: (tx: IDBTransaction) => Promise<void>,
  ): Promise<void> {
    // Sliced: a doc of new chunks (first save after a server open) joins
    // hundreds of MB of fragment text at 1M channels.
    const { manifest, chunks } = await this.chunker(id).encodeSliced(snapshot.doc);
    const other = storeName === BASE_STORE ? WORKING_STORE : BASE_STORE;
    const db = await this.opener.open();
    const stores = extra ? [storeName, other, CHUNK_STORE, META_STORE] : [storeName, other, CHUNK_STORE];
    await runTransaction(db, stores, 'readwrite', async (tx) => {
      const chunkStore = tx.objectStore(CHUNK_STORE);
      const [stored, otherRecord] = await Promise.all([
        requestToPromise(chunkStore.getAllKeys(chunkRange(id))),
        requestToPromise(tx.objectStore(other).get(id) as IDBRequest<SnapshotRecord | undefined>),
      ]);
      const have = new Set(stored.map(k => (k as [string, string])[1]));
      for (const chunk of chunks) {
        if (have.has(chunk.key)) continue;
        chunkStore.put({ projectId: id, ...chunk } satisfies ChunkRecord);
        have.add(chunk.key);
      }
      const record: SnapshotRecord = { projectId: id, manifest, ...(snapshot.pmSync ? { pmSync: snapshot.pmSync } : {}) };
      tx.objectStore(storeName).put(record);
      // Garbage: chunks neither this manifest nor the other one references.
      const keep = new Set([...manifest.chunks, ...(otherRecord?.manifest?.chunks ?? [])]);
      for (const key of have) if (!keep.has(key)) chunkStore.delete([id, key]);
      if (extra) await extra(tx);
    });
  }

  /**
   * Reads one snapshot (manifest + its chunks) from `storeName`. Chunks an
   * overlapping read of the same project already fetches are taken from it
   * (`SharedReads`: chunk keys are content hashes, so equal keys are equal
   * content).
   */
  private async getSnapshot(storeName: string, id: string): Promise<StoredSnapshot | null> {
    let shared = this.sharedReads.get(id);
    if (!shared) this.sharedReads.set(id, (shared = { active: 0, chunks: new Map() }));
    shared.active++;
    try {
      const db = await this.opener.open();
      const read = await runTransaction(db, [storeName, CHUNK_STORE], 'readonly', async (tx) => {
        const record = await requestToPromise(tx.objectStore(storeName).get(id) as IDBRequest<SnapshotRecord | undefined>);
        if (!record?.manifest) return null;
        const chunkStore = tx.objectStore(CHUNK_STORE);
        // Fetches are issued in this transaction; chunks another read is
        // fetching are awaited after it.
        const chunks = record.manifest.chunks.map((key) => {
          let pending = shared.chunks.get(key);
          if (!pending) {
            pending = requestToPromise(chunkStore.get([id, key]) as IDBRequest<ChunkRecord | undefined>)
              .then(chunk => (chunk ? { chunk, fragments: fragmentsOfChunks([chunk]) } : null));
            shared.chunks.set(key, pending);
          }
          return pending;
        });
        return { record, chunks };
      });
      if (!read) return null;
      const { record } = read;
      const chunks = await Promise.all(read.chunks);
      if (chunks.some(c => !c)) throw new Error(`[project-store] snapshot of ${id} refers to missing chunks`);
      const list = (chunks as ReadChunk[]).map(c => c.chunk);
      const fragments = (chunks as ReadChunk[]).flatMap(c => c.fragments);
      // The next write of this project reuses these chunks (same fragment objects).
      this.chunker(id).remember(fragments, list);
      return {
        doc: docOfManifest(record.manifest, fragments),
        ...(record.pmSync ? { pmSync: record.pmSync } : {}),
      };
    }
    finally {
      // The last overlapping read drops the shared chunks (later reads fetch again).
      if (--shared.active === 0 && this.sharedReads.get(id) === shared) this.sharedReads.delete(id);
    }
  }

  // ── Outbox ─────────────────────────────────────────────────────────────────

  async appendOutbox(entry: NewOutboxEntry): Promise<OutboxEntry> {
    const db = await this.opener.open();
    return runTransaction(db, [OUTBOX_STORE, COUNTER_STORE], 'readwrite', async (tx) => {
      const outbox = tx.objectStore(OUTBOX_STORE);
      const counters = tx.objectStore(COUNTER_STORE);

      // Next order = max(persisted counter, highest stored order) + 1. The
      // max-scan makes the counter self-healing should it ever be lost.
      const counter = await requestToPromise(counters.get(OUTBOX_ORDER_COUNTER) as IDBRequest<CounterRecord | undefined>);
      const lastCursor = await requestToPromise(outbox.index(OUTBOX_BY_ORDER).openCursor(null, 'prev'));
      const lastOrder = (lastCursor?.value as OutboxEntry | undefined)?.order ?? 0;
      const order = Math.max(counter?.value ?? 0, lastOrder) + 1;
      counters.put({ name: OUTBOX_ORDER_COUNTER, value: order } satisfies CounterRecord);

      // Coalescing (D8): drop the pending entry with the same dedupKey.
      if (entry.dedupKey !== undefined) {
        const dedupIndex = outbox.index(OUTBOX_BY_PROJECT_DEDUP);
        const keys = await requestToPromise(dedupIndex.getAllKeys([entry.projectId, entry.dedupKey]));
        for (const key of keys) outbox.delete(key);
      }

      const stored: OutboxEntry = { ...entry, order };
      outbox.put(stored);
      return stored;
    });
  }

  async getOutbox(projectId: string): Promise<OutboxEntry[]> {
    const db = await this.opener.open();
    // The compound index already yields entries sorted by `order`.
    return runTransaction(db, [OUTBOX_STORE], 'readonly', tx =>
      requestToPromise(
        tx.objectStore(OUTBOX_STORE).index(OUTBOX_BY_PROJECT_ORDER).getAll(projectRange(projectId)) as IDBRequest<OutboxEntry[]>,
      ));
  }

  async updateOutbox(entries: OutboxEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const db = await this.opener.open();
    await runTransaction(db, [OUTBOX_STORE], 'readwrite', async (tx) => {
      const outbox = tx.objectStore(OUTBOX_STORE);
      for (const entry of entries) {
        const existing = await requestToPromise(outbox.get(entry.id) as IDBRequest<OutboxEntry | undefined>);
        // Acked meanwhile → nothing to rewrite. Order/project stay authoritative.
        if (!existing) continue;
        outbox.put({ ...entry, projectId: existing.projectId, order: existing.order });
      }
    });
  }

  async ackOutbox(ids: string[]): Promise<void> {
    const validIds = ids.filter(id => typeof id === 'string' && id.length > 0);
    if (validIds.length === 0) return;
    const db = await this.opener.open();
    await runTransaction(db, [OUTBOX_STORE], 'readwrite', (tx) => {
      const outbox = tx.objectStore(OUTBOX_STORE);
      for (const id of validIds) outbox.delete(id);
    });
  }

  async countPending(projectId?: string): Promise<number> {
    const db = await this.opener.open();
    return runTransaction(db, [OUTBOX_STORE], 'readonly', (tx) => {
      const outbox = tx.objectStore(OUTBOX_STORE);
      if (projectId === undefined) return requestToPromise(outbox.count());
      return requestToPromise(outbox.index(OUTBOX_BY_PROJECT_ORDER).count(projectRange(projectId)));
    });
  }

  // ── Maintenance ────────────────────────────────────────────────────────────

  async clearAll(): Promise<void> {
    const db = await this.opener.open();
    // The order counter survives on purpose: `order` stays strictly
    // monotonic for the lifetime of the database, even across logouts.
    const stores = ALL_STORES.filter(name => name !== COUNTER_STORE);
    this.chunkers.clear();
    await runTransaction(db, stores, 'readwrite', (tx) => {
      for (const name of stores) tx.objectStore(name).clear();
    });
  }
}

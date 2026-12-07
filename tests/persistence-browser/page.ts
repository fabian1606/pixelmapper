/**
 * Browser side of the persistence harness (bundled by `browser.ts`). Exposes
 * `window.__harness.run({ path, shape, channels })`, which builds a scale
 * project and runs the old or the new persistence path against the real
 * IndexedDB of this (on-disk) profile, returning one row per phase.
 */

import { buildScaleProject, type ScaleShape } from '~/utils/engine/scale-project';
import { deserializeProject, serializeProject, type ProjectSnapshot } from '~/utils/engine/serialize';
import { IndexedDbProjectStore } from '~/utils/persistence/project-store/indexeddb-project-store';
import { docContentHash, snapshotContentHash } from '~/utils/sync/snapshot-content-hash';
import { deserializeDoc } from '~/utils/sync/snapshot-doc/doc-deserialize';
import { LiveDoc } from '~/utils/sync/snapshot-doc/live-doc';
import { snapshotRequestJson } from '~/utils/sync/snapshot-doc/server-body';
import type { SnapshotDoc } from '~/utils/sync/snapshot-doc/snapshot-doc';
import type { Fixture } from '~/utils/engine/core/fixture';
import { heapMb, installPutProbe, peakHeapMb, phase, putsNote, resetPuts, rows, sleep, syncBlock, type PhaseRow } from './measure';

// ── Types ───────────────────────────────────────────────────────────────────

/** Which persistence path to measure. */
type PathName = 'old' | 'new';

/** Arguments of one run. */
interface RunOptions { path: PathName; shape: ScaleShape; channels: number }

/** Result of one run. */
interface RunResult { rows: PhaseRow[]; peakHeapMb: number; userAgent: string; fixtures: number }

/** Project id used in both databases. */
const PROJECT_ID = 'scale-project';

// ── Shared ──────────────────────────────────────────────────────────────────

/** Builds the scale project as its own (recorded) phase. */
async function build(shape: ScaleShape, channels: number): Promise<Fixture[]> {
  const fixtures = await phase('build project', () => syncBlock(() => buildScaleProject(shape, channels)), f => `${f.length} fixtures`);
  if (!fixtures) throw new Error('building the scale project failed');
  return fixtures;
}

/** Sets a new value on the first channel of fixture `k` (a single-pixel edit). */
function editPixel(fixture: Fixture, value: number): void {
  const config = fixture.channels[0]!.chaserConfig;
  if (!config) throw new Error('scale fixture without chaser config');
  config.stepValues = [value];
}

// ── New path ────────────────────────────────────────────────────────────────

/** Snapshot docs, chunked IndexedDB store, doc load / hash / server body. */
async function runNew(fixtures: Fixture[]): Promise<void> {
  const liveDoc = new LiveDoc({
    parts: () => ({ sceneNodes: fixtures, savedPresets: [], globalBases: {}, modifiers: [] }),
    fixtures: () => fixtures,
  });

  // First capture: prewarm in 8 ms slices (yielding in between), then capture.
  let slices = 0;
  let doc = await phase('first capture (prewarm slices + capture)', async () => {
    for (;;) {
      slices++;
      if (syncBlock(() => liveDoc.prewarm(performance.now() + 8))) break;
      await sleep(0);
    }
    return syncBlock(() => liveDoc.capture());
  }, () => `${slices} slices`);
  if (!doc) return;

  const store = new IndexedDbProjectStore({ dbName: 'pm-bench-new' });
  await store.ready();
  installPutProbe();

  resetPuts();
  await phase('putWorkingSnapshot (first, all chunks)', () => store.putWorkingSnapshot(PROJECT_ID, { doc: doc! }), () => putsNote());

  // Single-pixel edit: note, capture, write again.
  const k = Math.floor(fixtures.length / 2);
  editPixel(fixtures[k]!, 7);
  liveDoc.note([fixtures[k]!]);
  doc = await phase('capture after 1-pixel edit', () => syncBlock(() => liveDoc.capture()));
  if (!doc) return;
  resetPuts();
  await phase('putWorkingSnapshot (after edit)', () => store.putWorkingSnapshot(PROJECT_ID, { doc: doc! }), () => putsNote());
  resetPuts();
  await phase('putBaseSnapshot (same doc)', () => store.putBaseSnapshot(PROJECT_ID, { doc: doc! }, 0), () => putsNote());
  store.close();
  doc = undefined;

  // Full load through a fresh store instance (no chunker memo).
  const fresh = new IndexedDbProjectStore({ dbName: 'pm-bench-new' });
  const loaded = await phase('load: getWorkingSnapshot', () => fresh.getWorkingSnapshot(PROJECT_ID));
  const loadedDoc = loaded?.doc;
  if (!loadedDoc) return;
  await phase('load: deserializeDoc', () => syncBlock(() => deserializeDoc(loadedDoc)), r => `${r.sceneNodes.length} nodes`);
  await phase('docContentHash', () => docContentHash(loadedDoc));
  await phase('snapshotRequestJson', () => syncBlock(() => snapshotRequestJson({}, loadedDoc)),
    b => `json ${b.json === null ? 'null' : `${(b.json.length / 1e6).toFixed(1)} M chars`}, ${(b.bytes / 2 ** 20).toFixed(1)} MiB`);
  fresh.close();
}

// ── Old path ────────────────────────────────────────────────────────────────

/** Opens the test database of the old layout (`{ projectId, snapshot }` records). */
function openOldDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('pm-bench-old', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('working-snapshots', { keyPath: 'projectId' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Resolves when `tx` committed. */
function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
  });
}

/** Whole-project `ProjectSnapshot`, one structured clone into IndexedDB. */
async function runOld(fixtures: Fixture[]): Promise<void> {
  let snapshot = await phase('serializeProject', () => syncBlock(() => serializeProject(fixtures, [], {}, [])));
  if (!snapshot) return;
  const snap = snapshot;

  let db = await openOldDb();
  await phase('IndexedDB put { projectId, snapshot }', async () => {
    const tx = db.transaction('working-snapshots', 'readwrite');
    syncBlock(() => tx.objectStore('working-snapshots').put({ projectId: PROJECT_ID, snapshot: snap }));
    await done(tx);
  });
  db.close();
  snapshot = undefined;

  // Read back through a new connection.
  db = await openOldDb();
  const record = await phase('IndexedDB get', async () => {
    const tx = db.transaction('working-snapshots', 'readonly');
    const req = tx.objectStore('working-snapshots').get(PROJECT_ID);
    await done(tx);
    return req.result as { snapshot: ProjectSnapshot } | undefined;
  });
  db.close();
  const loaded = record?.snapshot;
  if (!loaded) return;
  await phase('deserializeProject', () => syncBlock(() => deserializeProject(loaded)), r => `${r.sceneNodes.length} nodes`);
  await phase('snapshotContentHash', () => snapshotContentHash(loaded));
}

// ── Entry ───────────────────────────────────────────────────────────────────

/** Runs one path for one shape; rows are returned to the runner. */
async function run(opts: RunOptions): Promise<RunResult> {
  rows.length = 0;
  heapMb();
  const fixtures = await build(opts.shape, opts.channels);
  if (opts.path === 'new') await runNew(fixtures);
  else await runOld(fixtures);
  return { rows: [...rows], peakHeapMb, userAgent: navigator.userAgent, fixtures: fixtures.length };
}

(window as unknown as { __harness: unknown }).__harness = { run };

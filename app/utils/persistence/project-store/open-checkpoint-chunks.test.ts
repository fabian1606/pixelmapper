/**
 * Opening a project and saving it again unchanged writes no chunk: the open
 * reads the working and the base snapshot (concurrently, as
 * `readLocalProject` does), the live doc is seeded with the stored
 * fragments, and the first checkpoint (`putBaseSnapshot`) and working write
 * after the open must reuse every chunk instead of re-joining the whole
 * scene text (1M channels: 2.6 s on the main thread right after the open).
 * Base and working share their chunk fragments (one parse per chunk). A
 * save whose chunks are all new (first save after an open from the server)
 * builds them in slices.
 */
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { SceneNode } from '~/utils/engine/core/group';
import { buildScaleProject } from '~/utils/engine/scale-project';
import { collectFixtures } from '~/utils/engine/scene-tree';
import type { ProjectParts } from '~/utils/engine/serialize';
import { DocChunker } from '~/utils/sync/snapshot-doc/doc-chunks';
import { LiveDoc } from '~/utils/sync/snapshot-doc/live-doc';
import { forEachFragment, type SnapshotDoc } from '~/utils/sync/snapshot-doc/snapshot-doc';
import { IndexedDbProjectStore } from './indexeddb-project-store';

/** Live doc over a mutable scene. */
function liveDocOf(scene: { nodes: SceneNode[] }): LiveDoc {
  return new LiveDoc({
    parts: () => ({ sceneNodes: scene.nodes, savedPresets: [], globalBases: {}, modifiers: [], clockEpoch: 1 }) as ProjectParts,
    fixtures: () => collectFixtures(scene.nodes) as Fixture[],
  });
}

/** Fragments of a doc in order. */
function fragmentsOf(doc: SnapshotDoc): unknown[] {
  const out: unknown[] = [];
  forEachFragment(doc.nodes, f => out.push(f));
  return out;
}

/** The store's chunk encoder of project `id` (its build counter). */
function chunkerOf(store: IndexedDbProjectStore, id: string): DocChunker {
  return (store as unknown as { chunker(id: string): DocChunker }).chunker(id);
}

/**
 * One session: open the project (working + base read at once), apply the
 * working doc to a live doc, save base + working; returns the chunks built
 * by the saves and the base / working fragment sharing.
 */
async function session(factory: IDBFactory): Promise<{ built: number; shared: boolean }> {
  const store = new IndexedDbProjectStore({ factory, dbName: 'open-checkpoint' });
  const [working, base] = await Promise.all([store.getWorkingSnapshot('p'), store.getBaseSnapshot('p')]);
  const w = fragmentsOf(working!.doc);
  const shared = fragmentsOf(base!.doc).every((f, i) => f === w[i]);
  const scene: { nodes: SceneNode[] } = { nodes: [] };
  const live = liveDocOf(scene);
  while (!live.prepare(working!.doc, performance.now() + 50));
  scene.nodes = live.deserialize(working!.doc).sceneNodes;
  const captured = live.capture();
  const before = chunkerOf(store, 'p').stats.built;
  await store.putBaseSnapshot('p', { doc: captured }, 0);
  await store.putWorkingSnapshot('p', { doc: captured });
  const built = chunkerOf(store, 'p').stats.built - before;
  store.close();
  return { built, shared };
}

describe('open → checkpoint', () => {
  it('reuses every chunk of an unchanged project; base and working share their fragments', async () => {
    const factory = new IDBFactory();
    // ~300 strips (510 channels each): ~50 chunks of ≤ 1 MB.
    const doc = liveDocOf({ nodes: buildScaleProject('strips', 300 * 510) }).capture();
    const first = new IndexedDbProjectStore({ factory, dbName: 'open-checkpoint' });
    await first.putBaseSnapshot('p', { doc }, 0);
    await first.putWorkingSnapshot('p', { doc });
    first.close();
    // The generated text is not what loading serializes (defaults filled):
    // the first session stores the loaded form, every chunk new.
    const one = await session(factory);
    expect(one.shared).toBe(true);
    expect(one.built).toBeGreaterThan(10);
    // Reopened: nothing changed, nothing is rebuilt.
    const two = await session(factory);
    expect(two.shared).toBe(true);
    expect(two.built).toBe(0);
  }, 120_000);

  it('builds new chunks in slices with the same result as the synchronous encode', async () => {
    const doc = liveDocOf({ nodes: buildScaleProject('strips', 200 * 510) }).capture();
    const sync = new DocChunker().encode(doc);
    // Count event-loop turns while the sliced encode runs.
    let turns = 0;
    let running = true;
    const tick = () => { if (running) { turns++; setTimeout(tick, 0); } };
    setTimeout(tick, 0);
    const sliced = await new DocChunker().encodeSliced(doc, 0);
    running = false;
    expect(sliced.manifest).toEqual(sync.manifest);
    expect(sliced.chunks.map(c => [c.key, c.text])).toEqual(sync.chunks.map(c => [c.key, c.text]));
    // It yielded (timers ran in between); the synchronous encode would give 0.
    expect(turns).toBeGreaterThanOrEqual(2);
  }, 120_000);
});

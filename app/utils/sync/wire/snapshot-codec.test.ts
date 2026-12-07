import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { collectFixtures } from '~/utils/engine/scene-tree';
import type { ProjectSnapshot } from '~/utils/engine/serialize';
import { unregisterExtension } from '~/utils/extensions/registry';
import {
  loadProjectState,
  RANDOM_PROJECT_KIND,
  randomProjectState,
  registerRandomProjectKinds,
  roundTripReport,
  type ProjectState,
} from '~/utils/engine/random-project';
import { buildScaleProject } from '~/utils/engine/scale-project';
import { canonicalStringify } from '~/utils/sync/snapshot-doc/canonical-json';
import { deserializeDoc } from '~/utils/sync/snapshot-doc/doc-deserialize';
import { makeFragment } from '~/utils/sync/snapshot-doc/fixture-fragment';
import { LiveDoc } from '~/utils/sync/snapshot-doc/live-doc';
import { readLoadBody } from '~/utils/sync/snapshot-doc/load-stream';
import { docFromSnapshot, docJsonParts, snapshotFromDoc, type SnapshotDoc } from '~/utils/sync/snapshot-doc/snapshot-doc';
import { clearSceneSegmentCache } from './scene-segments';
import { COMPACT_SCENE_KEY, expandCompactDoc, expandCompactSnapshot, isCompactSnapshot, snapshotWireBody } from './snapshot-codec';

/**
 * Compact server snapshots: every path a snapshot comes back from the server
 * (streamed `load-project`, invoke fallback, restore / version details)
 * yields exactly the project that was saved, for every feature of the
 * snapshot model (seeded random projects of `random-project.ts`).
 */

// ── Helpers ──────────────────────────────────────────────────────────────────

/** LiveDoc capture of a project state (as the engine store saves it). */
function docOf(state: ProjectState): SnapshotDoc {
  return new LiveDoc({ parts: () => state, fixtures: () => collectFixtures(state.sceneNodes) }).capture();
}

/** Project state of a doc, loaded like the store does. */
function stateOfDoc(doc: SnapshotDoc): ProjectState {
  const head = loadProjectState({ ...snapshotFromDoc({ head: doc.head, nodes: [] }) } as ProjectSnapshot);
  return { ...head, sceneNodes: deserializeDoc(doc).sceneNodes };
}

/** The snapshot JSON text the server stores for a compact save (always compact here). */
async function compactSnapshotText(doc: SnapshotDoc): Promise<string> {
  const body = await snapshotWireBody({ projectId: 'p', sequenceNumber: 1 }, doc, { plainMaxBytes: 0 });
  expect(body.compact).toBe(true);
  return JSON.stringify((JSON.parse(body.json!) as { snapshot: unknown }).snapshot);
}

const SEEDS = Array.from({ length: 40 }, (_, i) => i + 1);

beforeAll(() => registerRandomProjectKinds());
afterAll(() => unregisterExtension(RANDOM_PROJECT_KIND.id.split('/')[0]!));

// ── Tests ────────────────────────────────────────────────────────────────────

describe('compact snapshot round trips (every feature)', () => {
  it('streamed load-project body → expand', async () => {
    for (const seed of SEEDS) {
      const report = await roundTripReport(randomProjectState(seed), {
        save: state => compactSnapshotText(docOf(state)),
        load: async (text) => {
          const body = readLoadBody(`{"snapshotSequence":1,"latestSequence":1,"tail":[],"snapshot":${text}}`, 997);
          return stateOfDoc(await expandCompactDoc(body.doc!));
        },
      });
      expect(report.firstTrip, `seed ${seed}`).toBeNull();
      expect(report.fixedPoint, `seed ${seed}`).toBeNull();
    }
  });

  it('invoke fallback (docFromSnapshot) and restore / details (plain snapshot) → expand', async () => {
    for (const seed of SEEDS.slice(0, 15)) {
      const viaDoc = await roundTripReport(randomProjectState(seed), {
        save: state => compactSnapshotText(docOf(state)),
        load: async text => stateOfDoc(await expandCompactDoc(docFromSnapshot(JSON.parse(text) as ProjectSnapshot))),
      });
      expect(viaDoc.firstTrip, `seed ${seed}`).toBeNull();
      const viaSnapshot = await roundTripReport(randomProjectState(seed), {
        save: state => compactSnapshotText(docOf(state)),
        load: async text => stateOfDoc(docFromSnapshot(await expandCompactSnapshot(JSON.parse(text) as ProjectSnapshot))),
      });
      expect(viaSnapshot.firstTrip, `seed ${seed}`).toBeNull();
    }
  });

  it('a project that fits is sent as the plain snapshot JSON, unchanged', async () => {
    const doc = docOf(randomProjectState(3));
    const body = await snapshotWireBody({ projectId: 'p', sequenceNumber: 4 }, doc);
    expect(body.compact).toBe(false);
    expect(body.json).toBe(`{"projectId":"p","sequenceNumber":4,"snapshot":${docJsonParts(doc).join('')}}`);
    // Compact but over the server limit: not sent.
    expect((await snapshotWireBody({}, doc, { maxBytes: 10 })).json).toBeNull();
  });

  it('large scenes: lossless, and an edit recompresses only its segment', async () => {
    clearSceneSegmentCache();
    const doc = docFromSnapshot({ sceneNodes: buildScaleProject('pixels', 30_000).map(f => JSON.parse(JSON.stringify(f))) } as never);
    const text = await compactSnapshotText(doc);
    const snapshot = JSON.parse(text) as Record<string, unknown>;
    expect(isCompactSnapshot(snapshot)).toBe(true);
    expect(snapshot.sceneNodes).toBeUndefined();
    expect(text.length).toBeLessThan(docJsonParts(doc).join('').length / 10);
    const back = await expandCompactDoc(docFromSnapshot(snapshot as never));
    expect(back.nodes.map(n => (n.kind === 'fixture' ? n.json : ''))).toEqual(doc.nodes.map(n => (n.kind === 'fixture' ? n.json : '')));

    // One fixture edited: every other segment is byte-identical (taken from the cache).
    const target = doc.nodes[5_000]!;
    const edited = target.kind === 'fixture' ? makeFragment(target.id, canonicalStringify({ ...JSON.parse(target.json), name: 'edited' })) : target;
    const segments = snapshot[COMPACT_SCENE_KEY] as string[];
    const next = JSON.parse(await compactSnapshotText({ head: doc.head, nodes: doc.nodes.map(n => (n === target ? edited : n)) }))[COMPACT_SCENE_KEY] as string[];
    expect(segments.length).toBeGreaterThan(5);
    expect(next.length).toBe(segments.length);
    expect(next.filter((s, i) => s !== segments[i])).toHaveLength(1);
  });
});

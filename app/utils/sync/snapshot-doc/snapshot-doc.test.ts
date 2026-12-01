import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { unregisterExtension } from '~/utils/extensions/registry';
import { collectFixtures } from '~/utils/engine/scene-tree';
import { serializeFixture, type ProjectSnapshot } from '~/utils/engine/serialize';
import {
  loadProjectState,
  MISSING_KIND_ID,
  RANDOM_PROJECT_KIND,
  randomProjectState,
  registerRandomProjectKinds,
  roundTripReport,
  Rng,
  type ProjectState,
} from '~/utils/engine/random-project';
import { buildProjectArchive, readProjectArchive } from '~/utils/persistence/project-archive';
import { IndexedDbProjectStore } from '~/utils/persistence/project-store';
import { CHUNK_STORE } from '~/utils/persistence/project-store/idb-helpers';
import { canonicalStringify } from './canonical-json';
import { deserializeDoc } from './doc-deserialize';
import { fixtureJson } from './fixture-fragment';
import { LiveDoc } from './live-doc';
import { docFromSnapshot, docJsonParts, snapshotFromDoc, type SnapshotDoc } from './snapshot-doc';
import { SERVER_SNAPSHOT_MAX_BYTES, snapshotRequestJson } from './server-body';

/**
 * Snapshot docs: canonical fragments equal the old canonical text, every
 * save / load path of a doc is lossless for every feature (seeded random
 * projects of `random-project.ts`), and IndexedDB writes store only the
 * chunks an edit changed.
 */

// ── Helpers ──────────────────────────────────────────────────────────────────

/** The old canonical text: JSON round trip, keys sorted, stringified. */
function oldCanonical(value: unknown): string {
  const sortKeys = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sortKeys);
    if (v === null || typeof v !== 'object') return v;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as object).sort()) out[k] = sortKeys((v as Record<string, unknown>)[k]);
    return out;
  };
  const text = JSON.stringify(value);
  return text === undefined ? 'null' : JSON.stringify(sortKeys(JSON.parse(text)));
}

/** A random JSON-ish value with the edge cases JSON.stringify treats specially. */
function randomValue(rng: Rng, depth = 0): unknown {
  const r = rng.next();
  if (depth > 3 || r < 0.35) {
    return rng.pick<unknown>([0, -0, 1.5, -2e-7, 1e21, NaN, Infinity, 'a"b\\c\n', 'é😀', '', true, false, null, undefined]);
  }
  if (r < 0.55) return Array.from({ length: rng.int(0, 4) }, () => randomValue(rng, depth + 1));
  if (r < 0.6) return new Date(1_700_000_000_000 + rng.int(0, 1000));
  const obj: Record<string, unknown> = {};
  for (const k of rng.shuffle(['b', 'a', '10', '9', 'Z', '_x', 'aa', 'ä'])) if (rng.next() < 0.5) obj[k] = randomValue(rng, depth + 1);
  return obj;
}

/** LiveDoc over a project state (what the engine store does with its fields). */
function liveDocOf(state: ProjectState): LiveDoc {
  return new LiveDoc({
    parts: () => state,
    fixtures: () => collectFixtures(state.sceneNodes),
  });
}

/** Project state of a doc: the scene through `deserializeDoc`, the head like the store loads it. */
function stateOfDoc(doc: SnapshotDoc): ProjectState {
  const head = loadProjectState({ ...snapshotFromDoc({ head: doc.head, nodes: [] }) } as ProjectSnapshot);
  return { ...head, sceneNodes: deserializeDoc(doc).sceneNodes };
}

/** Number of stored chunks of every project. */
async function chunkCount(factory: IDBFactory): Promise<number> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = factory.open('pixelmapper-projects');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const n = await new Promise<number>((resolve, reject) => {
    const req = db.transaction([CHUNK_STORE], 'readonly').objectStore(CHUNK_STORE).count();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  db.close();
  return n;
}

const SEEDS = Array.from({ length: 60 }, (_, i) => i + 1);

beforeAll(() => registerRandomProjectKinds());
afterAll(() => {
  unregisterExtension(RANDOM_PROJECT_KIND.id.split('/')[0]!);
  void MISSING_KIND_ID;
});

// ── Canonical text ───────────────────────────────────────────────────────────

describe('canonical JSON', () => {
  it('equals the old sort-keys round trip on random values', () => {
    const rng = new Rng(7);
    for (let i = 0; i < 2000; i++) {
      const v = randomValue(rng);
      expect(canonicalStringify(v)).toBe(oldCanonical(v));
    }
  });

  it('fixture fragments equal the canonical serializeFixture text', () => {
    for (const seed of SEEDS) {
      for (const f of collectFixtures(randomProjectState(seed).sceneNodes)) {
        expect(fixtureJson(f), `seed ${seed} fixture ${String(f.id)}`).toBe(oldCanonical(serializeFixture(f)));
      }
    }
  });
});

// ── Lossless round trips ─────────────────────────────────────────────────────

describe('doc save / load round trips (every feature)', () => {
  it('live capture → IndexedDB (chunks) → fresh store → deserializeDoc', async () => {
    const factory = new IDBFactory();
    let n = 0;
    for (const seed of SEEDS) {
      const report = await roundTripReport(randomProjectState(seed), {
        save: async (state) => {
          const id = `p${++n}`;
          await new IndexedDbProjectStore({ factory }).putWorkingSnapshot(id, { doc: liveDocOf(state).capture() });
          return id;
        },
        load: async (id) => {
          const stored = await new IndexedDbProjectStore({ factory }).getWorkingSnapshot(id);
          return stateOfDoc(stored!.doc);
        },
      });
      expect(report.firstTrip, `seed ${seed}`).toBeNull();
      expect(report.fixedPoint, `seed ${seed}`).toBeNull();
    }
  });

  it('server / export JSON (docJsonParts) → docFromSnapshot → deserializeDoc', async () => {
    for (const seed of SEEDS) {
      const report = await roundTripReport(randomProjectState(seed), {
        save: state => docJsonParts(liveDocOf(state).capture()).join(''),
        load: text => stateOfDoc(docFromSnapshot(JSON.parse(text) as ProjectSnapshot)),
      });
      expect(report.firstTrip, `seed ${seed}`).toBeNull();
      expect(report.fixedPoint, `seed ${seed}`).toBeNull();
    }
  });

  it('server request body carries the same snapshot', () => {
    const doc = liveDocOf(randomProjectState(3)).capture();
    const body = snapshotRequestJson({ projectId: 'p', sequenceNumber: 4 }, doc);
    expect(JSON.parse(body.json!)).toEqual({ projectId: 'p', sequenceNumber: 4, snapshot: snapshotFromDoc(doc) });
    expect(snapshotRequestJson({}, doc, 10).json).toBeNull();
    expect(SERVER_SNAPSHOT_MAX_BYTES).toBe(40 * 1024 * 1024);
  });

  it('.pmproject archive (project.json from fragments) → import', async () => {
    for (const seed of SEEDS.slice(0, 20)) {
      const report = await roundTripReport(randomProjectState(seed), {
        save: state => buildProjectArchive({ name: 'x', snapshot: liveDocOf(state).capture(), plugins: [], bundles: [] }),
        load: bytes => stateOfDoc(docFromSnapshot(readProjectArchive(bytes).project.snapshot)),
      });
      expect(report.firstTrip, `seed ${seed}`).toBeNull();
      expect(report.fixedPoint, `seed ${seed}`).toBeNull();
    }
  });
});

// ── Incremental storage ──────────────────────────────────────────────────────

describe('IndexedDB chunks', () => {
  it('an edit writes one chunk; base and working share chunks; garbage is collected', async () => {
    const factory = new IDBFactory();
    const store = new IndexedDbProjectStore({ factory });
    const state = randomProjectState(5, { fixtures: 400 });
    const live = liveDocOf(state);
    await store.putWorkingSnapshot('p', { doc: live.capture() });
    const first = await chunkCount(factory);
    expect(first).toBeGreaterThan(1);
    // Base = same content: no new chunk.
    await store.putBaseSnapshot('p', { doc: live.capture() }, 0);
    expect(await chunkCount(factory)).toBe(first);

    // One fixture changes: exactly one new chunk (the old one stays for the base).
    const fixtures = collectFixtures(state.sceneNodes);
    const f = fixtures[200]!;
    f.name = `${f.name} (edited)`;
    live.note([f]);
    const edited = live.capture();
    await store.putWorkingSnapshot('p', { doc: edited });
    expect(await chunkCount(factory)).toBe(first + 1);
    // The base moves on too: the replaced chunk is garbage now.
    await store.putBaseSnapshot('p', { doc: edited }, 1);
    expect(await chunkCount(factory)).toBe(first);

    // A fresh instance reads exactly the edited doc.
    const read = await new IndexedDbProjectStore({ factory }).getWorkingSnapshot('p');
    expect(snapshotFromDoc(read!.doc)).toEqual(snapshotFromDoc(edited));
    await store.deleteProject('p');
    expect(await chunkCount(factory)).toBe(0);
  });

  it('a doc round trip through docFromSnapshot keeps fragments identical', () => {
    const doc = liveDocOf(randomProjectState(9)).capture();
    const again = docFromSnapshot(snapshotFromDoc(doc));
    expect(docJsonParts(again)).toEqual(docJsonParts(doc));
  });
});

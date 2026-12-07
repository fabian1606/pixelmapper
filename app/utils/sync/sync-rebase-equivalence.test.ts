import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick, ref } from 'vue';
import type { LiveDoc, LiveDocHost } from '~/utils/sync/snapshot-doc/live-doc';
import type { ProjectSnapshot } from '~/utils/engine/serialize';
import type { ProjectStatePort, ReplayableChange } from '~/utils/sync/project-state-port';
import type { PendingRow, RebaseOutput } from '~/utils/sync/sync-rebase';
import type { PlainRebaseOutput, PlainStatePort } from '~/utils/sync/sync-rebase-reference';
import { seededRandom } from '~/utils/engine/perf-test-helpers';
import { randomBaseProject, randomChange, type ChangeSide } from '~/utils/sync/sync-rebase-random-changes';

/**
 * Old vs new rebase on the real engine store (randomized, seeded).
 *
 * New = `computeRebase` over `SnapshotDoc`s with the store's own port
 * (`createEngineStatePort` built exactly as the store's private
 * `getStatePort`: `LiveDoc.capture` / `applyProjectDoc` / `LiveDoc.note` /
 * `getReplayContext`; the store's `LiveDoc` instance is reached through a
 * tracking subclass, since the store does not export it).
 * Old = the former plain-snapshot rebase (`sync-rebase-reference.ts`) with
 * the former port: capture = JSON copy of `serializeProjectParts(parts)`
 * (the store's `projectParts()`, the fields the former `buildSnapshot`
 * serialized, `recomputeRequires` included), apply =
 * `applyProjectSnapshot`, replay = `replayChange`.
 *
 * Per seed: a small base project, 0–6 remote and 1–10 pending changes
 * (real command / live-op payloads, hot fixtures shared by both sides, so
 * conflicts, deletes of edited fixtures and no-ops occur). Both rebases
 * start from the same local state (base + pending); new base, working
 * state, rebased rows, skipped rows, conflicts and the final live state
 * must be equal. Timers (flush throttle) are faked so flushes run at the
 * same points in both runs.
 *
 * `PM_SEEDS=a,b` runs only those seeds (repro).
 */

// ── Store LiveDoc tracking ───────────────────────────────────────────────────

/** LiveDoc instances created since start (the store creates one). */
const tracked = vi.hoisted(() => ({ docs: [] as unknown[] }));

vi.mock('~/utils/sync/snapshot-doc/live-doc', async (importOriginal) => {
  const mod = await importOriginal<typeof import('~/utils/sync/snapshot-doc/live-doc')>();
  /** Same LiveDoc, remembered on construction. */
  class TrackedLiveDoc extends mod.LiveDoc {
    constructor(host: LiveDocHost) {
      super(host);
      tracked.docs.push(this);
    }
  }
  return { ...mod, LiveDoc: TrackedLiveDoc };
});

// ── Fake worker ──────────────────────────────────────────────────────────────

/** Engine worker stand-in: accepts every message, renders nothing. */
class FakeWorker {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  static all: FakeWorker[] = [];
  constructor() { FakeWorker.all.push(this); }
  postMessage() {}
  terminate() {}
}

// ── Seeds ────────────────────────────────────────────────────────────────────

const SEEDS = process.env.PM_SEEDS
  ? process.env.PM_SEEDS.split(',').map(Number)
  : Array.from({ length: 120 }, (_, i) => i + 1);

// ── Harness ──────────────────────────────────────────────────────────────────

/** Everything a case needs (built once: booting the store is slow). */
interface Harness {
  oldPort: PlainStatePort;
  newPort: ProjectStatePort;
  /** Plain JSON of the live state (former capture). */
  plainLive(): ProjectSnapshot;
  /** Plain JSON of the store LiveDoc's incremental capture. */
  docLive(): ProjectSnapshot;
  /** Fresh doc of `snapshot`. */
  docOf(snapshot: ProjectSnapshot): ReturnType<ProjectStatePort['capture']>;
  /** Plain snapshot of a doc. */
  plainOf(doc: ReturnType<ProjectStatePort['capture']>): ProjectSnapshot;
  computeOld(base: ProjectSnapshot, remote: ReplayableChange[], pending: PendingRow[]): PlainRebaseOutput;
  computeNew(base: ProjectSnapshot, remote: ReplayableChange[], pending: PendingRow[]): RebaseOutput;
}

let h: Harness;

/** Runs pending timers (flush throttle) and microtasks / watchers. */
async function settle(): Promise<void> {
  vi.advanceTimersByTime(40);
  for (let i = 0; i < 4; i++) {
    await nextTick();
    await Promise.resolve();
  }
  vi.advanceTimersByTime(40);
}

/** Plain JSON copy. */
const json = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Rows in a comparable form (id, type, kind, payload as JSON). */
const rowsOf = (rows: PendingRow[]) => rows.map(r => ({ id: r.id, type: r.type, kind: r.kind, payload: json(r.payload) }));

/** Diagnostic text of a case (printed on failure). */
function describeCase(seed: number, remote: ReplayableChange[], pending: PendingRow[]): string {
  return `seed ${seed}\nremote: ${JSON.stringify(remote)}\npending: ${JSON.stringify(pending)}`;
}

// ── Test ─────────────────────────────────────────────────────────────────────

describe('rebase: snapshot docs = former plain snapshots (real engine store)', () => {
  beforeAll(async () => {
    globalThis.indexedDB = new IDBFactory();
    const g = globalThis as Record<string, unknown>;
    g.Worker = FakeWorker;
    g.fetch = async () => new Response(null, { status: 404 });
    g.useSupabaseClient = () => ({ auth: { getSession: async () => ({ data: { session: null } }), onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }) } });
    g.useSupabaseUser = () => ref(null);
    g.useRuntimeConfig = () => ({ public: { supabase: { url: 'http://localhost' } } });
    g.useRouter = () => ({ push() {} });
    setActivePinia(createPinia());

    const { useEngineStore } = await import('~/stores/engine-store');
    // Command factories register on import (the app imports them with the UI).
    await Promise.all([
      import('~/components/engine/commands/move-fixture-command'),
      import('~/components/engine/commands/rotate-fixture-command'),
      import('~/components/engine/commands/update-dmx-command'),
      import('~/components/engine/commands/set-channel-values-command'),
      import('~/components/engine/commands/rename-command'),
      import('~/components/engine/commands/delete-node-command'),
      import('~/components/engine/commands/add-fixture-command'),
      import('~/components/engine/commands/move-nodes-command'),
    ]);
    const { serializeProjectParts } = await import('~/utils/engine/serialize');
    const { createEngineStatePort, createReplayLiveContext, replayChange } = await import('~/utils/sync/engine-state-port');
    const { computeRebase } = await import('~/utils/sync/sync-rebase');
    const { computeRebasePlain } = await import('~/utils/sync/sync-rebase-reference');
    const { docFromSnapshot, snapshotFromDoc } = await import('~/utils/sync/snapshot-doc/snapshot-doc');

    const store = useEngineStore();
    const init = store.initEngine();
    for (const w of FakeWorker.all) w.onmessage?.({ data: { type: 'ready' } } as MessageEvent);
    await init;
    expect(tracked.docs).toHaveLength(1);
    const liveDoc = tracked.docs[0] as LiveDoc;
    // The store's `projectParts()` (what the former `buildSnapshot` serialized).
    const parts = () => (liveDoc as unknown as { host: LiveDocHost }).host.parts();
    const engineStore = store as unknown as Parameters<typeof createReplayLiveContext>[0];
    const liveCtx = createReplayLiveContext(engineStore);

    const oldPort: PlainStatePort = {
      capture: () => json(serializeProjectParts(parts())),
      apply: snapshot => store.applyProjectSnapshot(snapshot),
      replay: change => replayChange(change, store.getReplayContext(), liveCtx),
    };
    // Exactly the store's `getStatePort()`.
    const newPort = createEngineStatePort({
      captureDoc: () => liveDoc.capture(),
      applyDoc: doc => store.applyProjectDoc(doc),
      noteChanged: fixtures => liveDoc.note(fixtures),
      replayContext: () => store.getReplayContext(),
      engineStore,
    });
    h = {
      oldPort,
      newPort,
      plainLive: () => oldPort.capture(),
      docLive: () => json(snapshotFromDoc(liveDoc.capture())),
      docOf: docFromSnapshot,
      plainOf: doc => json(snapshotFromDoc(doc)),
      computeOld: (base, remote, pending) => computeRebasePlain({ port: oldPort, base, remote, pending }),
      computeNew: (base, remote, pending) => computeRebase({ port: newPort, base: docFromSnapshot(base), remote, pending }),
    };
    // Deterministic flush points from here on (the throttle reads performance.now()).
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'] });
  });

  afterAll(() => {
    vi.useRealTimers();
  });

  /** Totals over all seeds (printed once; sanity that the cases are not trivial). */
  const totals = { remote: 0, pending: 0, rebased: 0, skipped: 0, conflicts: 0, changedState: 0 };

  for (const seed of SEEDS) {
    it(`seed ${seed}`, async () => {
      const rand = seededRandom(seed * 7919 + 1);
      const base = randomBaseProject(rand);
      const fixtureIds = base.sceneNodes.flatMap(function ids(n): string[] {
        return n._type === 'group' ? n.children.flatMap(ids) : [String(n.id)];
      });
      const hot = fixtureIds.slice(0, 3);

      // Generate each side on the store (scratch): every change sees the
      // state the previous ones of its side produced.
      const generate = (count: number, side: ChangeSide): ReplayableChange[] => {
        h.oldPort.apply(base);
        const out: ReplayableChange[] = [];
        for (let i = 0; i < count; i++) {
          const change = randomChange(rand, h.oldPort.capture(), side);
          out.push(json(change));
          expect(h.oldPort.replay(json(change)), `handler of ${change.type}`).toBe(true);
        }
        return out;
      };
      const remote = generate(Math.floor(rand() * 7), { prefix: 'r', counter: 0, hot });
      const pendingChanges = generate(1 + Math.floor(rand() * 10), { prefix: 'p', counter: 0, hot });
      const pending: PendingRow[] = pendingChanges.map((c, i) => ({
        id: `row-${i}`, type: c.type, kind: c.type.includes('.') ? 'live-op' : 'command', payload: c.payload,
      }));
      const info = describeCase(seed, remote, pending);

      // Old: local state = base + pending, then the former rebase.
      await settle();
      h.oldPort.apply(base);
      for (const c of pending) h.oldPort.replay(json(c));
      await settle();
      const old = h.computeOld(base, json(remote), json(pending));
      const oldLiveSync = h.plainLive();
      await settle();
      const oldLive = h.plainLive();

      // New: same local state through the doc port, then the doc rebase.
      h.newPort.apply(h.docOf(base));
      for (const c of pending) h.newPort.replay(json(c));
      await settle();
      const next = h.computeNew(base, json(remote), json(pending));
      const newLiveSync = h.plainLive();
      const newDocSync = h.docLive();
      await settle();
      const newLive = h.plainLive();
      const newDoc = h.docLive();

      expect(h.plainOf(next.newBase), `newBase\n${info}`).toEqual(old.newBase);
      expect(h.plainOf(next.working), `working\n${info}`).toEqual(old.working);
      expect(rowsOf(next.rebased), `rebased\n${info}`).toEqual(rowsOf(old.rebased));
      expect(next.skipped.map(r => r.id), `skipped\n${info}`).toEqual(old.skipped.map(r => r.id));
      expect(json(next.conflicts), `conflicts\n${info}`).toEqual(json(old.conflicts));
      expect(newLiveSync, `live state right after the rebase\n${info}`).toEqual(oldLiveSync);
      expect(newLive, `live state after the flush\n${info}`).toEqual(oldLive);
      // The incremental capture of the live state equals a full serialization.
      expect(newDocSync, `incremental capture after the rebase\n${info}`).toEqual(newLiveSync);
      expect(newDoc, `incremental capture after the flush\n${info}`).toEqual(newLive);
      // The working state is the live state after the rebase.
      expect(h.plainOf(next.working), `working = live\n${info}`).toEqual(newLiveSync);

      totals.remote += remote.length;
      totals.pending += pending.length;
      totals.rebased += old.rebased.length;
      totals.skipped += old.skipped.length;
      totals.conflicts += old.conflicts.length;
      // Cases whose rebased changes changed the state (not all no-ops).
      if (JSON.stringify(old.working) !== JSON.stringify(old.newBase)) totals.changedState++;
    });
  }

  it('cases are not trivial', () => {
    process.stderr.write(`[rebase equivalence] totals ${JSON.stringify(totals)}\n`);
    if (SEEDS.length < 50) return;
    expect(totals.skipped).toBeGreaterThan(10);
    expect(totals.conflicts).toBeGreaterThan(10);
    expect(totals.rebased).toBeGreaterThan(200);
    expect(totals.changedState).toBeGreaterThan(SEEDS.length / 2);
  });
});

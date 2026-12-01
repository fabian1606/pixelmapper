import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { describe, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { ref } from 'vue';
import type { Fixture } from '~/utils/engine/core/fixture';
import { buildScaleProject, type ScaleShape } from '~/utils/engine/scale-project';

/**
 * Persistence at 1M channels, old path vs new path (opt-in:
 * `PM_SCALE_BENCH=1 NODE_OPTIONS=--max-old-space-size=12000 bunx vitest run
 * app/utils/sync/persistence-scale.bench.test.ts --silent=false`;
 * `PM_SCALE_CHANNELS`, `PM_SCALE_SHAPE` = strips | pixels, `PM_OLD_REBASE=0`
 * skips the old rebase, which keeps ~11 full snapshots alive).
 *
 * Node + fake-indexeddb: IndexedDB numbers here are a JS emulation (the
 * structured clone of the old path is measured with `structuredClone`);
 * real-browser IndexedDB and main-thread numbers: `tests/persistence-browser`.
 * Old path = the former code that still exists (`serializeProject`,
 * `deserializeProject`, `snapshotContentHash`, the former rebase in
 * `sync-rebase-reference.ts` with a JSON-copy port).
 */

// ── Opt-in ───────────────────────────────────────────────────────────────────

const ENABLED = process.env.PM_SCALE_BENCH === '1';
const CHANNELS = Number(process.env.PM_SCALE_CHANNELS ?? 1_000_000);
const SHAPES: ScaleShape[] = process.env.PM_SCALE_SHAPE ? [process.env.PM_SCALE_SHAPE as ScaleShape] : ['strips', 'pixels'];
const OLD_REBASE = process.env.PM_OLD_REBASE !== '0';

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Engine worker stand-in (packets ignored). */
class FakeWorker {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  static all: FakeWorker[] = [];
  constructor() { FakeWorker.all.push(this); }
  postMessage() {}
  terminate() {}
}

/** Heap in MB after a GC (when exposed). */
function heapMb(): number {
  (globalThis as { gc?: () => void }).gc?.();
  return Math.round(process.memoryUsage().heapUsed / 1e6);
}

/** ms of a synchronous call. */
function timed<T>(fn: () => T): [T, number] {
  const t = performance.now();
  const out = fn();
  return [out, performance.now() - t];
}

/** ms of an async call. */
async function timedAsync<T>(fn: () => Promise<T>): Promise<[T, number]> {
  const t = performance.now();
  const out = await fn();
  return [out, performance.now() - t];
}

const ms = (n: number) => `${n.toFixed(0)} ms`;

// ── Bench ────────────────────────────────────────────────────────────────────

describe.skipIf(!ENABLED)('persistence at scale: old vs new', () => {
  for (const shape of SHAPES) {
    it(`${shape}, ${CHANNELS} channels`, async () => {
      const rows: string[] = [];
      const row = (name: string, before: string, after: string) => rows.push(`| ${name} | ${before} | ${after} |`);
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
      await import('~/components/engine/commands/set-channel-values-command');
      await import('~/components/engine/commands/move-fixture-command');
      const { serializeProject, deserializeProject, serializeProjectParts } = await import('~/utils/engine/serialize');
      const { snapshotContentHash, docContentHash } = await import('~/utils/sync/snapshot-content-hash');
      const { LiveDoc } = await import('~/utils/sync/snapshot-doc/live-doc');
      const { deserializeDoc } = await import('~/utils/sync/snapshot-doc/doc-deserialize');
      const { DocChunker } = await import('~/utils/sync/snapshot-doc/doc-chunks');
      const { snapshotRequestJson } = await import('~/utils/sync/snapshot-doc/server-body');
      const { IndexedDbProjectStore } = await import('~/utils/persistence/project-store');
      const { computeRebase } = await import('~/utils/sync/sync-rebase');
      const { computeRebasePlain } = await import('~/utils/sync/sync-rebase-reference');
      const { createReplayLiveContext, replayChange } = await import('~/utils/sync/engine-state-port');
      const { docFromSnapshot } = await import('~/utils/sync/snapshot-doc/snapshot-doc');

      // ── Pure serializer paths (no store) ──
      const heap0 = heapMb();
      const nodes = buildScaleProject(shape, CHANNELS);
      const heapProject = heapMb() - heap0;
      const [oldSnap, tSer] = timed(() => serializeProject(nodes, [], {}, []));
      const heapOldSnap = heapMb() - heap0 - heapProject;
      const [, tCopy] = timed(() => JSON.parse(JSON.stringify(oldSnap)));
      const [, tClone] = timed(() => structuredClone(oldSnap));
      const [, tDe] = timed(() => deserializeProject(oldSnap));
      const [, tOldHash] = await timedAsync(() => snapshotContentHash(oldSnap));

      // New: cold capture through prewarm slices (as the writer does).
      const live = new LiveDoc({ parts: () => ({ sceneNodes: nodes, savedPresets: [], globalBases: {}, modifiers: [] }), fixtures: () => nodes });
      let slices = 0;
      let longest = 0;
      const tCold0 = performance.now();
      for (;;) {
        const t = performance.now();
        const done = live.prewarm(t + 8);
        longest = Math.max(longest, performance.now() - t);
        slices++;
        if (done) break;
      }
      const [doc, tCapture] = timed(() => live.capture());
      const tCold = performance.now() - tCold0;
      const heapDoc = heapMb() - heap0 - heapProject - heapOldSnap;
      const [, tLoad] = timed(() => deserializeDoc(doc));
      const [, tNewHash] = await timedAsync(() => docContentHash(doc));
      const [body, tBody] = timed(() => snapshotRequestJson({}, doc));

      // Single-pixel edit → autosave (capture + chunk encode + IndexedDB put).
      const store = new IndexedDbProjectStore({ factory: new IDBFactory() });
      const [, tFirstPut] = await timedAsync(() => store.putWorkingSnapshot('p', { doc }));
      const victim = nodes[Math.floor(nodes.length / 2)]! as Fixture;
      const edits: number[][] = [];
      for (let k = 0; k < 5; k++) {
        victim.channels[0]!.chaserConfig.stepValues = [k];
        live.note([victim]);
        const t0 = performance.now();
        live.scrub(performance.now() + 2);
        const edited = live.capture();
        const t1 = performance.now();
        new DocChunker().encode(edited);
        const t2 = performance.now();
        await store.putWorkingSnapshot('p', { doc: edited });
        const t3 = performance.now();
        edits.push([t1 - t0, t2 - t1, t3 - t2]);
      }
      const med = (i: number) => [...edits.map(e => e[i]!)].sort((a, b) => a - b)[2]!;
      const [, tReadSame] = await timedAsync(() => store.getWorkingSnapshot('p'));
      // The former autosave: full serialize + one structured clone.
      const [, tOldAutosave] = timed(() => structuredClone(serializeProject(nodes, [], {}, [])));

      row('full serialize', `${ms(tSer)} (serializeProject) + ${ms(tCopy)} port JSON copy`, `cold capture ${ms(tCold)} in ${slices} slices (longest ${longest.toFixed(1)} ms) + final capture ${ms(tCapture)}`);
      row('full load (deserialize)', ms(tDe), `${ms(tLoad)} deserializeDoc (open: parsed in 8 ms slices first)`);
      row('content hash', ms(tOldHash), ms(tNewHash));
      row('IndexedDB write (Node emulation)', `${ms(tClone)} structuredClone`, `${ms(tFirstPut)} first (fake-indexeddb, all chunks)`);
      row('IndexedDB read (Node emulation)', '—', ms(tReadSame));
      row('autosave after 1-pixel edit', `${ms(tOldAutosave)} (serialize + clone)`, `capture ${med(0).toFixed(1)} + encode ${med(1).toFixed(1)} + put ${med(2).toFixed(1)} ms (median of 5)`);
      row('server body', `JSON.stringify of ${(JSON.stringify(oldSnap).length / 1e6).toFixed(0)} M chars`, `${body.json === null ? 'not built (over 40 MiB)' : 'built'} after ${ms(tBody)}, ${(body.bytes / 1048576).toFixed(0)} MiB`);
      row('heap', `project ${heapProject} MB, old snapshot +${heapOldSnap} MB`, `doc (fragments) +${heapDoc} MB`);

      // ── Rebase with 10 pending changes on a real store ──
      const engineStore = useEngineStore();
      const init = engineStore.initEngine();
      for (const w of FakeWorker.all) w.onmessage?.({ data: { type: 'ready' } } as MessageEvent);
      await init;
      const base = serializeProject(nodes, [], { RED: 0, GREEN: 0, BLUE: 0, DIMMER: 0 }, []);
      const baseDoc = docFromSnapshot(base);
      const flat = () => engineStore.flatFixtures as unknown as Fixture[];
      /** 10 single-pixel value changes and 2 remote moves (payloads by id). */
      const pick = (i: number) => flat()[Math.floor((i + 1) * flat().length / 14)]!;
      const valueChange = (f: Fixture, v: number) => {
        const ch = f.channels[0]!;
        const before = { stepValues: [...ch.chaserConfig.stepValues], colorValue: ch.colorValue, chaserConfig: JSON.parse(JSON.stringify(ch.chaserConfig)) };
        const after = { ...before, stepValues: [v], chaserConfig: { ...before.chaserConfig, stepValues: [v] } };
        return { type: 'SetChannelValues', kind: 'command' as const, payload: { changes: [{ fixtureId: f.id, channelIndex: 0, before, after }], description: 'Color' } };
      };
      const applyMs: number[] = [];
      const t0 = performance.now();
      engineStore.applyProjectDoc(baseDoc);
      applyMs.push(performance.now() - t0);
      const pending = Array.from({ length: 10 }, (_, i) => ({ id: `p${i}`, ...valueChange(pick(i), 10 + i) }));
      const remote = [0, 1].map(i => {
        const f = pick(11 + i);
        return { type: 'MoveFixture', payload: { before: [{ id: f.id, x: f.fixturePosition.x, y: f.fixturePosition.y }], after: [{ id: f.id, x: 0.5, y: 0.5 }] } };
      });
      const port = engineStore.getStatePort();
      // Live state = base + pending (as before a rebase).
      for (const p of pending) port.replay({ type: p.type, payload: p.payload });
      const [outNew, tNewRebase] = timed(() => computeRebase({ port, base: baseDoc, remote, pending }));
      let oldRebase = 'skipped (PM_OLD_REBASE=0)';
      if (OLD_REBASE) {
        const liveCtx = createReplayLiveContext(engineStore as never);
        const oldPort = {
          capture: () => JSON.parse(JSON.stringify(serializeProjectParts({ sceneNodes: engineStore.sceneNodes as never, savedPresets: [], globalBases: engineStore.globalBases, modifiers: [] }))),
          apply: (s: never) => engineStore.applyProjectSnapshot(s),
          replay: (c: { type: string; payload: unknown }) => replayChange(c, engineStore.getReplayContext(), liveCtx),
        };
        try {
          const [outOld, tOldRebase] = timed(() => computeRebasePlain({ port: oldPort as never, base, remote, pending }));
          oldRebase = `${ms(tOldRebase)} (${outOld.rebased.length} rebased)`;
        }
        catch (err) {
          oldRebase = `failed: ${String(err)}`;
        }
      }
      row('rebase, 10 pending + 2 remote', oldRebase, `${ms(tNewRebase)} (${outNew.rebased.length} rebased; apply of a doc ${ms(applyMs[0]!)})`);

      console.log(`\n### ${shape}, ${CHANNELS.toLocaleString('en')} channels (Node ${process.version}, vitest)\n\n| step | before (old path) | after (new path) |\n|---|---|---|\n${rows.join('\n')}\n`);
    }, 3_600_000);
  }
});

import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick, ref, triggerRef } from 'vue';
import type { Fixture } from '~/utils/engine/core/fixture';
import { buildScaleProject, type ScaleShape } from '~/utils/engine/scale-project';

/**
 * Main-thread benchmark of the engine store at up to 1M channels (opt-in:
 * `PM_SCALE_BENCH=1 bunx vitest run app/stores/engine-store-scale.bench.test.ts`;
 * `PM_SCALE_CHANNELS` overrides the size, `PM_SCALE_SHAPE` = strips | pixels).
 * A real `engine-store` with a stubbed worker: every operation is driven
 * through the store API the UI uses, its synchronous main-thread time is
 * measured until the store is quiescent (watchers, flush, microtask
 * dispatch), then the dispatched packets are applied to a real WASM engine
 * and one frame is rendered ("engine has the new state").
 */

// ── Opt-in ───────────────────────────────────────────────────────────────────

const ENABLED = process.env.PM_SCALE_BENCH === '1';
const CHANNELS = Number(process.env.PM_SCALE_CHANNELS ?? 1_000_000);
const SHAPES: ScaleShape[] = process.env.PM_SCALE_SHAPE ? [process.env.PM_SCALE_SHAPE as ScaleShape] : ['strips', 'pixels'];
const CORE = join(__dirname, '../../rs-engine/core/pkg');

// ── Fake worker ──────────────────────────────────────────────────────────────

/** A dispatched packet (copied payload). */
type Dispatch = { packetType: number; data: Uint8Array };
const dispatched: Dispatch[] = [];
const workers: FakeWorker[] = [];

/** Engine worker stand-in: records dispatched packets. */
class FakeWorker {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  constructor() { workers.push(this); }
  postMessage(m: { type: string; packetType?: number; data?: ArrayBuffer; packet?: ArrayBuffer }) {
    if (m.type === 'dispatch' && m.packetType !== undefined && m.data) dispatched.push({ packetType: m.packetType, data: new Uint8Array(m.data) });
    if (m.type === 'modifiers-sync' && m.packet) dispatched.push({ packetType: 0x16, data: new Uint8Array(m.packet) });
  }
  terminate() {}
}

beforeEach(() => {
  workers.length = 0;
  dispatched.length = 0;
  globalThis.indexedDB = new IDBFactory();
  (globalThis as Record<string, unknown>).Worker = FakeWorker;
  (globalThis as Record<string, unknown>).fetch = async () => new Response(null, { status: 404 });
  (globalThis as Record<string, unknown>).useSupabaseClient = () => ({ auth: { getSession: async () => ({ data: { session: null } }), onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }) } });
  (globalThis as Record<string, unknown>).useSupabaseUser = () => ref(null);
  (globalThis as Record<string, unknown>).useRuntimeConfig = () => ({ public: { supabase: { url: 'http://localhost' } } });
  (globalThis as Record<string, unknown>).useRouter = () => ({ push() {} });
  setActivePinia(createPinia());
});
afterEach(() => { dispatched.length = 0; });

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Waits `ms` (lets the 16 ms flush throttle window pass). */
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/** Runs pending watchers and microtasks (no timers). */
async function quiesce(): Promise<void> {
  for (let i = 0; i < 4; i++) { await nextTick(); await Promise.resolve(); }
}

/** Heap in MB after a GC (when exposed). */
function heapMb(): number {
  (globalThis as { gc?: () => void }).gc?.();
  return Math.round(process.memoryUsage().heapUsed / 1e6);
}

/** Human summary of packets: `0x15:12kB`. */
function summary(list: Dispatch[]): string {
  return list.map(d => `0x${d.packetType.toString(16)}:${(d.data.byteLength / 1024).toFixed(0)}kB`).join(' ');
}

// ── Bench ────────────────────────────────────────────────────────────────────

describe.skipIf(!ENABLED)('engine store at scale (benchmark)', () => {
  for (const shape of SHAPES) {
    it(`${shape}, ${CHANNELS} channels`, async () => {
      const rows: string[] = [];
      const core = existsSync(join(CORE, 'rs_engine_core_bg.wasm')) ? await import(join(CORE, 'rs_engine_core.js')) : null;
      if (core) await core.default({ module_or_path: readFileSync(join(CORE, 'rs_engine_core_bg.wasm')) });
      const engine = core ? new core.WasmEngine() : null;
      let elapsed = 0;

      /** Applies the dispatched packets to the WASM engine, renders a frame. */
      const applyEngine = (): string => {
        if (!engine) return '';
        const t = performance.now();
        for (const d of dispatched) engine.dispatch(d.packetType, d.data);
        const a = performance.now() - t;
        elapsed += 16;
        const t2 = performance.now();
        engine.render(elapsed, 16);
        return `engine apply ${a.toFixed(1)} ms + frame ${(performance.now() - t2).toFixed(1)} ms`;
      };

      /** Measures `op` until quiescent; logs time, packets and engine apply. */
      const measure = async (name: string, op: () => void | Promise<void>) => {
        await sleep(20);
        dispatched.length = 0;
        const t = performance.now();
        await op();
        await quiesce();
        const ms = performance.now() - t;
        const packets = summary(dispatched);
        // Traced stages (utils/perf `trace`) of this op, summed by name.
        const stages = new Map<string, number>();
        for (const e of performance.getEntriesByType('measure')) stages.set(e.name, (stages.get(e.name) ?? 0) + e.duration);
        performance.clearMeasures();
        performance.clearMarks();
        const top = [...stages].filter(([, d]) => d >= 1).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([n, d]) => `${n} ${d.toFixed(0)}`).join(', ');
        rows.push(`| ${name} | ${ms.toFixed(1)} | ${packets} | ${applyEngine()} | ${top} |`);
      };

      const { useEngineStore } = await import('~/stores/engine-store');
      const { useHistory } = await import('~/components/engine/composables/use-history');
      const { serializeProject } = await import('~/utils/engine/serialize');
      const { SetChannelValuesCommand, createSnapshot } = await import('~/components/engine/commands/set-channel-values-command');
      const { MoveFixtureCommand } = await import('~/components/engine/commands/move-fixture-command');
      const { AddFixturesCommand } = await import('~/components/engine/commands/add-fixture-command');
      const store = useEngineStore();
      const init = store.initEngine();
      for (const w of workers) w.onmessage?.({ data: { type: 'ready' } } as MessageEvent);
      await init;
      await sleep(20);

      performance.clearMeasures();
      performance.clearMarks();
      const heap0 = heapMb();
      let snapshot: ReturnType<typeof serializeProject> | null = serializeProject(buildScaleProject(shape, CHANNELS), [], {}, []);
      const heapSnap = heapMb();
      await measure('load project (applyProjectSnapshot)', () => store.applyProjectSnapshot(snapshot!));
      // The snapshot is garbage after the load (as in the app): drop it so
      // its ~1 GB does not slow every later GC.
      snapshot = null;
      const heapLoaded = heapMb();
      rows.push(`| heap: snapshot ${heapSnap - heap0} MB, store after load ${heapLoaded - heap0} MB | | | | |`);

      const history = useHistory();
      const fixtures = store.flatFixtures as unknown as Fixture[];
      const pixelsOf = (n: number) => {
        const out: { fixture: Fixture; channelIndex: number }[] = [];
        for (const f of fixtures) {
          for (let c = 0; c < f.channels.length && out.length < n * 3; c++) out.push({ fixture: f, channelIndex: c });
          if (out.length >= n * 3) break;
        }
        return out;
      };
      /** SetChannelValues for `n` pixels set to `v`. */
      const colorCommand = (n: number, v: number) => {
        const map = new Map();
        for (const ref of pixelsOf(n)) {
          const ch = ref.fixture.channels[ref.channelIndex]!;
          const before = createSnapshot(ch);
          const after = { ...createSnapshot(ch), chaserConfig: { ...before.chaserConfig!, stepValues: [v] } };
          map.set(ref, { before, after });
        }
        return new SetChannelValuesCommand(map, 'Color');
      };

      const one1 = colorCommand(1, 17);
      await measure('colour 1 pixel (command)', () => history.execute(one1));
      const tenK = colorCommand(10_000, 33);
      await measure('colour 10k pixels (command)', () => history.execute(tenK));
      const wheelTargets = pixelsOf(10_000);
      await measure('colour-wheel tick, 10k selected', () => {
        for (const r of wheelTargets) r.fixture.channels[r.channelIndex]!.chaserConfig.stepValues[0] = 99;
        store.markChannelsDirty(wheelTargets.map(r => r.fixture));
      });
      await measure('undo (colour 10k)', () => history.undo());

      const one = fixtures[5]!;
      await measure('move 1 fixture (drag frame)', () => {
        one.fixturePosition.x += 0.001;
        store.triggerCanvasSync([one]);
      });
      const many = fixtures.slice(0, 10_000);
      await measure(`move ${many.length} fixtures (drag frame)`, () => {
        for (const f of many) f.fixturePosition.x += 0.001;
        store.triggerCanvasSync(many);
      });
      await measure('move command 1 fixture', () => history.execute(new MoveFixtureCommand([one], [{ id: one.id, x: one.fixturePosition.x, y: one.fixturePosition.y }], [{ id: one.id, x: 0.3, y: 0.3 }])));
      await measure('master fader tick', () => store.setMasterLevel(0.5));
      await measure('master fader tick 2', () => store.setMasterLevel(0.4));
      const groupIds = many.map(f => f.id);
      await measure('group fader tick (10k-fixture group)', () => store.setGroupLevel('group:g', groupIds, 0.6));
      await measure('group fader tick 2', () => store.setGroupLevel('group:g', groupIds, 0.5));
      const extra = buildScaleProject(shape, 3)[0]!;
      extra.id = 'extra';
      extra.startAddress = 1_100_000;
      await measure('add 1 fixture (command)', () => history.execute(new AddFixturesCommand(store.sceneNodes, [extra])));
      await measure('undo (delete it again)', () => history.undo());
      await measure('redo (add it again)', () => history.redo());
      await measure('generic flush (unknown change)', () => { triggerRef(store.sceneNodes as never); store.flushEngineOutput(); });

      const report = `\n### ${shape}, ${CHANNELS} channels, ${fixtures.length} fixtures\n\n| op | main thread ms | packets | engine | traced stages (ms) |\n|---|---|---|---|---|\n${rows.join('\n')}\n`;
      console.log(report);
      if (process.env.PM_SCALE_OUT) appendFileSync(process.env.PM_SCALE_OUT, report);
      engine?.free();
    }, 600_000);
  }
});

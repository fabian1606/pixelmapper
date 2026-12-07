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

      /**
       * Measures `op(k)` `repeat` times until quiescent; logs the median and
       * the max main-thread time, and packets / engine apply / traced
       * stages of the last run.
       */
      const measure = async (name: string, op: (k: number) => void | Promise<void>, repeat = 1) => {
        const times: number[] = [];
        for (let k = 0; k < repeat; k++) {
          await sleep(20);
          dispatched.length = 0;
          performance.clearMeasures();
          performance.clearMarks();
          const t = performance.now();
          await op(k);
          await quiesce();
          times.push(performance.now() - t);
          if (k < repeat - 1) applyEngine();
        }
        const sorted = [...times].sort((a, b) => a - b);
        const median = sorted[Math.floor(sorted.length / 2)]!;
        const ms = repeat > 1 ? `${median.toFixed(1)} (max ${sorted.at(-1)!.toFixed(1)}, n=${repeat})` : median.toFixed(1);
        const packets = summary(dispatched);
        // Traced stages (utils/perf `trace`) of this op, summed by name.
        const stages = new Map<string, number>();
        for (const e of performance.getEntriesByType('measure')) stages.set(e.name, (stages.get(e.name) ?? 0) + e.duration);
        performance.clearMeasures();
        performance.clearMarks();
        const top = [...stages].filter(([, d]) => d >= 1).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([n, d]) => `${n} ${d.toFixed(0)}`).join(', ');
        rows.push(`| ${name} | ${ms} | ${packets} | ${applyEngine()} | ${top} |`);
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

      if (process.env.PM_SCALE_PROFILE) {
        // Profiling run: many single-pixel commands only.
        const cmds = Array.from({ length: 40 }, (_, k) => colorCommand(1, k));
        const inspector = await import('node:inspector');
        const session = new inspector.Session();
        session.connect();
        const post = (m: string, p?: object) => new Promise<unknown>((res, rej) => session.post(m, p ?? {}, (e, r) => (e ? rej(e) : res(r))));
        await post('Profiler.enable');
        await post('Profiler.start');
        await measure('colour 1 pixel (command, profile)', k => history.execute(cmds[k]!), 40);
        const { profile } = await post('Profiler.stop') as { profile: object };
        const { writeFileSync } = await import('node:fs');
        writeFileSync(process.env.PM_SCALE_PROFILE!, JSON.stringify(profile));
        console.log(rows.join('\n'));
        return;
      }
      const ones = Array.from({ length: 5 }, (_, k) => colorCommand(1, 17 + k));
      await measure('colour 1 pixel (command)', k => history.execute(ones[k]!), 5);
      const tens = Array.from({ length: 3 }, (_, k) => colorCommand(10_000, 33 + k));
      await measure('colour 10k pixels (command)', k => history.execute(tens[k]!), 3);
      await measure('undo / redo (colour 10k)', k => (k % 2 === 0 ? history.undo() : history.redo()), 4);
      const wheelTargets = pixelsOf(10_000);
      const wheelFixtures = [...new Set(wheelTargets.map(r => r.fixture))];
      await measure('colour-wheel tick, 10k pixels selected', (k) => {
        for (const r of wheelTargets) r.fixture.channels[r.channelIndex]!.chaserConfig.stepValues[0] = 90 + k;
        store.markChannelsDirty(wheelFixtures);
      }, 7);

      const one = fixtures[5]!;
      await measure('move 1 fixture (drag frame)', () => {
        one.fixturePosition.x += 0.001;
        store.triggerCanvasSync([one]);
      }, 9);
      const many = fixtures.slice(0, 10_000);
      await measure(`move ${many.length} fixtures (drag frame)`, () => {
        for (const f of many) f.fixturePosition.x += 0.001;
        store.triggerCanvasSync(many);
      }, 5);
      await measure('move command 1 fixture', k => history.execute(new MoveFixtureCommand([one], [{ id: one.id, x: one.fixturePosition.x, y: one.fixturePosition.y }], [{ id: one.id, x: 0.3 + k * 0.01, y: 0.3 }])), 5);
      await measure('master fader: first tick below full (map build)', () => store.setMasterLevel(0.5));
      await measure('master fader tick', k => store.setMasterLevel(0.4 - k * 0.01), 9);
      const groupIds = many.map(f => f.id);
      await measure('group fader (10k fixtures): first tick (map build)', () => store.setGroupLevel('group:g', groupIds, 0.6));
      await measure('group fader tick', k => store.setGroupLevel('group:g', groupIds, 0.5 - k * 0.01), 9);
      const extras = Array.from({ length: 3 }, (_, k) => {
        const f = buildScaleProject(shape, 3)[0]!;
        f.id = `extra-${k}`;
        f.startAddress = 1_100_000 + k * 600;
        return f;
      });
      await measure('add 1 fixture (command, dimming active)', k => history.execute(new AddFixturesCommand(store.sceneNodes, [extras[k]!])), 3);
      await measure('undo add (dimming active)', () => history.undo(), 3);
      store.setMasterLevel(1);
      store.setGroupLevel('group:g', groupIds, 1);
      await measure('redo add (nothing dimmed)', () => history.redo(), 3);
      await measure('generic flush (unknown change)', () => { triggerRef(store.sceneNodes as never); store.flushEngineOutput(); }, 3);

      // Motion + texture effect on every fixture (the e2e "add effect" action), undo / redo.
      const effect = {
        id: 'bench-effect', category: 'color', layer: 'motion', fixtureIds: fixtures.map(f => f.id),
        motion: { timing: { speed: { mode: 'beat', timeMs: 4000, beatValue: 8, beatOffset: 0 }, playback: 'loop' }, items: [{ id: 'm1', start: 0, end: 1, row: 0, kind: 'travel', origin: { x: 0, y: 0.5 }, front: 'band', envelope: { attack: 0.25, hold: 0.25, release: 0.5, gap: 0, repeat: 1 }, easing: 'linear', strength: 1, target: { x: 1, y: 0.5 } }] },
        texture: { timing: { speed: { mode: 'beat', timeMs: 4000, beatValue: 8, beatOffset: 0 }, playback: 'loop' }, items: [{ id: 't1', start: 0, end: 1, row: 0, kind: 'noise', anchor: 'progress', strengthCurve: [], params: { frequency: 0.5, variation: 1, coherence: 0, sync: 0, hardness: 0.2, rate: 8 } }] },
      } as unknown as import('~/utils/effects/types').Effect;
      await measure('add motion+texture effect (all fixtures)', () => store.commitEffectChanges([{ effectId: effect.id, before: null, after: effect }], 'bench add effect'));
      await measure('undo / redo effect', k => (k % 2 === 0 ? history.undo() : history.redo()), 4);

      const report = `\n### ${shape}, ${CHANNELS} channels, ${fixtures.length} fixtures\n\n| op | main thread ms | packets | engine | traced stages (ms) |\n|---|---|---|---|---|\n${rows.join('\n')}\n`;
      console.log(report);
      if (process.env.PM_SCALE_OUT) appendFileSync(process.env.PM_SCALE_OUT, report);
      engine?.free();
    }, 600_000);
  }
});

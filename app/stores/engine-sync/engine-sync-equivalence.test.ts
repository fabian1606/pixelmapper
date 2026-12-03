import 'fake-indexeddb/auto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { IDBFactory } from 'fake-indexeddb';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick, ref } from 'vue';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Effect } from '~/utils/effects/types';
import {
  buildChannelsBin, buildEffectsBin, buildLayoutBin, buildModifiersBin, TYPE_CHAN_BIN, TYPE_EFFECTS_BIN, TYPE_HIGHLIGHT_BIN,
  TYPE_INTENSITY_BIN, TYPE_INTENSITY_FACTORS, TYPE_LAYOUT_BIN, TYPE_MODIFIERS_BIN, TYPE_OVERRIDES_BIN,
} from '~/utils/connectors/binary-encoder';
import { buildIntensityMap, encodeIntensityFactors } from '~/utils/engine/intensity';
import { encodeOverrides } from '~/utils/engine/overrides';
import { buildHighlightSlots, encodeHighlight } from '~/utils/engine/highlight-overlay';
import { applyEffectCyclesReference } from '~/utils/effects/effect-cycles-reference';
import { applyEffectGradients } from '~/utils/effects/gradient-bake';
import { sidebarPatternGroups } from '~/utils/effects/pattern';
import { at, bar, beats, chaser, FULL, movingHead, par } from '~/utils/engine/golden/rig';
import { fx, seg, tex, timing } from '~/utils/engine/golden/effect-builders';
import { seededRandom } from '~/utils/engine/perf-test-helpers';

/**
 * Randomized equivalence of the incremental engine sync (`EngineSync`,
 * delta packets 0x1B / 0x1C, intensity map + factors) with a full rebuild.
 *
 * A real engine store drives a stubbed worker whose messages go into a real
 * WASM engine ("A", incremental: exactly what the worker would get, a
 * respawned worker included, which replays the host's cache). After every
 * random edit (move, rotate, add, delete, repatch, values, chaser timing,
 * ranges, master / group levels, blackout, effects with gradients, overrides,
 * highlight, undo / redo, worker respawn) a fresh engine ("B") is fed full
 * packets built from the store's model with the real builders, and both
 * must render identical frames. The model must also be a fixed point of the
 * full pipeline the store used to run on every flush (step gradients,
 * global bases): incremental syncs may skip none of it.
 *
 * Effect cycles: B gets the former host pipeline (common cycles written
 * into every member chaser by `applyEffectCyclesReference`, effects packet
 * without chaser cycles), A the current one (cycle pairs in the effects
 * packet, derived per channel by the engine): identical frames prove the
 * engine derivation bit-identical to the former host writes.
 */

// ── Engine core ──────────────────────────────────────────────────────────────

/** The `rs-engine-core` engine API used here. */
interface CoreEngine {
  reset_clock(bpm: number): void;
  set_wall_clock(ms: number): void;
  render(t: number, dt: number): void;
  dispatch(type: number, data: Uint8Array): number;
  get_dmx_view(): Uint8Array;
  free(): void;
}
let Core: { WasmEngine: new () => CoreEngine } | null = null;
/** wasm-pack output (not via scripts/engine-packages.ts: it needs a file URL, which happy-dom lacks). */
const CORE = join(__dirname, '../../../rs-engine/core/pkg');
const coreReady = existsSync(join(CORE, 'rs_engine_core_bg.wasm'));

/** Loads and initializes the core module. */
async function loadCore(): Promise<{ WasmEngine: new () => CoreEngine }> {
  const core = await import(join(CORE, 'rs_engine_core.js'));
  await core.default({ module_or_path: readFileSync(join(CORE, 'rs_engine_core_bg.wasm')) });
  return core;
}

/** Wall clock epoch of the renders (highlight blink phase). */
const WALL = 1_700_000_000_000;

// ── Fake worker (engine A) ───────────────────────────────────────────────────

const workers: FakeWorker[] = [];
/** Packets the current engine rejected (must stay empty). */
const rejected: string[] = [];

/** Worker stand-in: applies every dispatched packet to its own WASM engine. */
class FakeWorker {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  engine: CoreEngine = FakeWorker.fresh();
  /** Every packet applied since the last reset (diagnostics). */
  log: [number, Uint8Array][] = [];
  private beat = setInterval(() => this.onmessage?.({ data: { type: 'heartbeat' } } as MessageEvent), 100);
  constructor() { workers.push(this); }
  static fresh(): CoreEngine {
    const e = new Core!.WasmEngine();
    e.reset_clock(120);
    return e;
  }
  postMessage(m: { type: string; packetType?: number; data?: ArrayBuffer; packet?: ArrayBuffer }) {
    if (m.type === 'dispatch' && m.packetType !== undefined && m.data) {
      this.log.push([m.packetType, new Uint8Array(m.data).slice()]);
      if (this.engine.dispatch(m.packetType, new Uint8Array(m.data)) < 0) rejected.push(`0x${m.packetType.toString(16)}`);
    }
    else if (m.type === 'modifiers-sync' && m.packet) {
      this.log.push([TYPE_MODIFIERS_BIN, new Uint8Array(m.packet).slice()]);
      if (this.engine.dispatch(TYPE_MODIFIERS_BIN, new Uint8Array(m.packet)) < 0) rejected.push('0x16');
    }
    else if (m.type === 'reset') {
      this.engine.free();
      this.engine = FakeWorker.fresh();
      this.log = [];
    }
  }
  terminate() { clearInterval(this.beat); }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/** Lets watchers, the flush throttle (16 ms) and the microtask dispatch run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 3; i++) await nextTick();
  await sleep(24);
  for (let i = 0; i < 3; i++) await nextTick();
}

/** A fixed point of the bases bake: true when it would change a channel. */
function basesWouldChange(fixtures: readonly Fixture[], bases: Record<string, number>): boolean {
  for (const f of fixtures) {
    for (const ch of f.channels) {
      const base = bases[ch.type];
      const cfg = ch.chaserConfig;
      if (base === undefined || cfg.isPlaying || cfg.stepValues.some(v => v !== 0)) continue;
      if (cfg.stepValues.length === 0 || !Object.is(cfg.stepValues[0], base)) return true;
    }
  }
  return false;
}

/** Diagnostics: (dmx indices, first step value) of every entry of a 0x15 / 0x1B payload. */
function channelEntries(d: Uint8Array): [number[], number][] {
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  let o = 0;
  const u8 = () => v.getUint8(o++);
  const u32 = () => { const x = v.getUint32(o, true); o += 4; return x; };
  const f32 = () => { const x = v.getFloat32(o, true); o += 4; return x; };
  const out: [number[], number][] = [];
  const count = u32();
  for (let e = 0; e < count; e++) {
    const n = u32();
    const dmx = Array.from({ length: n }, u32);
    const steps = u8(); u8(); u8();
    o += 26;
    const values = Array.from({ length: steps }, f32);
    u8(); f32();
    const nl = u8();
    o += nl * 4;
    out.push([dmx, values[0] ?? 0]);
  }
  return out;
}

// ── Test ─────────────────────────────────────────────────────────────────────

describe.skipIf(!coreReady)('incremental engine sync = full rebuild (randomized)', () => {
  beforeAll(async () => {
    Core = await loadCore();
  });
  afterAll(() => {
    for (const w of workers) w.terminate();
  });

  for (const seed of (process.env.PM_SEEDS ?? '1,2,3').split(',').map(Number)) {
    it(`seed ${seed}: every step renders like a fresh full sync`, async () => {
      for (const w of workers) w.terminate();
      workers.length = 0;
      rejected.length = 0;
      vi.resetModules();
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
      const { useHistory } = await import('~/components/engine/composables/use-history');
      const { serializeProject } = await import('~/utils/engine/serialize');
      const { SetChannelValuesCommand, createSnapshot } = await import('~/components/engine/commands/set-channel-values-command');
      const { MoveFixtureCommand } = await import('~/components/engine/commands/move-fixture-command');
      const { RotateFixtureCommand } = await import('~/components/engine/commands/rotate-fixture-command');
      const { AddFixturesCommand } = await import('~/components/engine/commands/add-fixture-command');
      const { DeleteNodesCommand } = await import('~/components/engine/commands/delete-node-command');
      const { UpdateDmxCommand } = await import('~/components/engine/commands/update-dmx-command');
      const { getManifest } = await import('~/utils/plugins/plugin-store');

      const store = useEngineStore();
      const history = useHistory();
      const init = store.initEngine();
      for (const w of workers) w.onmessage?.({ data: { type: 'ready' } } as MessageEvent);
      await init;

      // Start rig: bars (multi-head), PARs (one playing), a moving head with
      // 16-bit pan/tilt, an RGBW PAR; one effect with a gradient.
      const rand = seededRandom(seed);
      const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;
      let nextId = 0;
      let nextAddress = 1;
      const makeFixture = (address = nextAddress): Fixture => {
        const id = `fx-${++nextId}`;
        const p = { x: 0.1 + 0.8 * rand(), y: 0.1 + 0.8 * rand(), rotation: Math.round(rand() * 4) * 30 };
        const kind = Math.floor(rand() * 4);
        const f = kind === 0
          ? bar(id, address, p, 2 + Math.floor(rand() * 5), 0.3, ['RED', 'GREEN', 'BLUE'], h => ({ RED: at(40 * h), GREEN: FULL(), BLUE: at(255 - 40 * h) }))
          : kind === 1
            ? par(id, address, p, ['DIMMER', 'RED', 'GREEN', 'BLUE'], { DIMMER: chaser([255, 90, 180], beats(0.5), beats(0.25)), RED: at(Math.floor(rand() * 256)), GREEN: FULL() })
            : kind === 2
              ? movingHead(id, address, p, true, { pan: at(100), tilt: at(160), panFine: at(30), tiltFine: at(200) })
              : par(id, address, p, ['RED', 'GREEN', 'BLUE', 'WHITE'], { RED: at(120), GREEN: at(60), WHITE: FULL() });
        nextAddress = address + f.channels.length + Math.floor(rand() * 3);
        return f;
      };
      const rig = Array.from({ length: 12 }, () => makeFixture());
      store.applyProjectSnapshot(serializeProject(rig, [], { RED: 0, GREEN: 0, BLUE: 0, DIMMER: 0 }, []));
      await settle();

      const flat = () => store.flatFixtures as unknown as Fixture[];
      /** This store's worker (a respawn replaces it; older stores' hosts may spawn their own). */
      const current = () => (store.engine as unknown as { host: { worker: FakeWorker } }).host.worker;
      const randomEffect = (n: number): Effect => {
        const ids = Array.from(new Set(Array.from({ length: 1 + Math.floor(rand() * 5) }, () => String(pick(flat()).id))));
        const e = rand() < 0.5
          ? fx(`e-${n}`, 'color', ids, { motion: [seg('travel', { origin: { x: 0.1, y: 0.5 }, target: { x: 0.9, y: 0.5 } })], motionTiming: timing(1 + Math.floor(rand() * 4)) })
          : fx(`e-${n}`, 'intensity', ids, { texture: [tex('noise')], textureTiming: timing(2) });
        if (rand() < 0.6) {
          e.gradients = [{ stepIndex: 0, from: { x: 0.1, y: 0.1 }, to: { x: 0.9, y: 0.9 }, fixtureIds: ids,
            stops: [{ pos: 0, values: { RED: 255, GREEN: 0, BLUE: 40, DIMMER: 200 } }, { pos: 1, values: { RED: 0, GREEN: 255, BLUE: 200, DIMMER: 30 } }] }];
        }
        return e;
      };

      // ── Steps ──
      type Step = [string, () => void | Promise<void>];
      let effectCounter = 0;
      /**
       * True when the step only called `markChannelsDirty` (no flush): the
       * store re-applies effect cycles / gradients on the next flush, like
       * the former code, so the fixed-point check waits for it.
       */
      let onlyMarked = false;
      /** Steps that never flush (a pending re-bake stays pending through them). */
      const NO_FLUSH = new Set(['master level', 'group level', 'overrides', 'highlight', 'respawn']);
      let stepName = '';
      let markedThisStep = false;
      const steps: Step[] = [
        ['move (drag, hinted)', () => {
          const fs = [pick(flat()), pick(flat())];
          for (const f of fs) { f.fixturePosition.x = rand(); f.fixturePosition.y = rand(); }
          store.triggerCanvasSync(fs);
        }],
        ['move (drag frame, positions only)', () => {
          const fs = [pick(flat()), pick(flat()), pick(flat())];
          for (const f of fs) { f.fixturePosition.x = rand(); f.fixturePosition.y = rand(); }
          store.triggerCanvasSync(fs, true);
        }],
        ['move (command)', () => {
          const f = pick(flat());
          history.execute(new MoveFixtureCommand(flat(), [{ id: f.id, x: f.fixturePosition.x, y: f.fixturePosition.y }], [{ id: f.id, x: rand(), y: rand() }]));
        }],
        ['move (unhinted flush)', () => {
          const f = pick(flat());
          f.positionZ = rand() * 0.2;
          store.flushEngineOutput();
        }],
        ['rotate (command)', () => {
          const f = pick(flat());
          history.execute(new RotateFixtureCommand(flat(), [{ id: f.id, rotation: f.rotation }], [{ id: f.id, rotation: Math.round(rand() * 360) }]));
        }],
        ['values (command)', () => {
          const f = pick(flat());
          const map = new Map();
          f.channels.forEach((ch, channelIndex) => {
            if (rand() < 0.5) return;
            const before = createSnapshot(ch);
            map.set({ fixture: f, channelIndex }, { before, after: { ...before, chaserConfig: { ...before.chaserConfig!, stepValues: [Math.floor(rand() * 256)] } } });
          });
          if (map.size > 0) history.execute(new SetChannelValuesCommand(map, 'Values'));
          else markedThisStep = onlyMarked;
        }],
        ['values (wheel tick, hinted)', () => {
          const fs = [pick(flat()), pick(flat())];
          for (const f of fs) for (const ch of f.channels) if (ch.type === 'RED' || ch.type === 'GREEN') ch.chaserConfig.stepValues[0] = Math.floor(rand() * 256);
          store.markChannelsDirty(fs);
          onlyMarked = markedThisStep = true;
        }],
        ['values (unhinted)', () => {
          const f = pick(flat());
          f.channels[0]!.chaserConfig.stepValues = [0];
          store.markChannelsDirty();
          onlyMarked = markedThisStep = true;
        }],
        ['chaser timing', () => {
          const f = pick(flat());
          const ch = pick(f.channels);
          const c = ch.chaserConfig;
          c.stepValues = [Math.floor(rand() * 256), Math.floor(rand() * 256), Math.floor(rand() * 256)];
          c.stepsCount = 1 + Math.floor(rand() * 3);
          c.isPlaying = rand() < 0.7;
          c.stepDuration = { mode: rand() < 0.5 ? 'beat' : 'time', timeMs: 200 + Math.floor(rand() * 800), beatValue: 0.25 + rand(), beatOffset: 0 };
          if (rand() < 0.3) c.stepLengths = [1, 2];
          store.markChannelsDirty([f]);
          if (rand() < 0.5) store.flushEngineOutput([f]);
          else onlyMarked = markedThisStep = true;
        }],
        ['range', () => {
          const f = pick(flat());
          const ch = pick(f.channels);
          ch.rangeMin = Math.floor(rand() * 50);
          ch.rangeMax = 200 + Math.floor(rand() * 55);
          store.flushEngineOutput([f]);
        }],
        ['add (command)', () => {
          // Sometimes on top of an existing fixture (overlapping DMX).
          const address = rand() < 0.3 ? pick(flat()).startAddress : nextAddress;
          history.execute(new AddFixturesCommand(store.sceneNodes, [makeFixture(address)]));
        }],
        ['delete (command)', () => {
          if (flat().length > 4) history.execute(new DeleteNodesCommand(store.sceneNodes, [pick(flat())]));
          else markedThisStep = onlyMarked;
        }],
        ['repatch (command)', () => {
          const f = pick(flat());
          const to = rand() < 0.3 ? pick(flat()).startAddress : 1 + Math.floor(rand() * 600);
          history.execute(new UpdateDmxCommand(f, f.startAddress, to));
        }],
        ['reorder', () => {
          // A sidebar move: the flat order (layout group indices) changes.
          const nodes = [...store.sceneNodes];
          const [node] = nodes.splice(Math.floor(rand() * nodes.length), 1);
          nodes.splice(Math.floor(rand() * (nodes.length + 1)), 0, node!);
          store.sceneNodes = nodes;
          store.flushEngineOutput([]);
        }],
        ['master level', () => store.setMasterLevel(rand() < 0.3 ? 1 : rand())],
        ['group level', () => {
          const ids = Array.from(new Set([pick(flat()).id, pick(flat()).id]));
          store.setGroupLevel(pick(['group:a', 'group:b', 'fixture:c']), ids, rand() < 0.2 ? 1 : rand());
        }],
        ['blackout press / release', async () => {
          store.pressOverwrite('k', 'blackout', {} as never);
          await settle();
          store.releaseOverwrite('k');
        }],
        ['effects', () => {
          const list = store.effects.filter(() => rand() < 0.6);
          if (rand() < 0.7) list.push(randomEffect(++effectCounter));
          store.setEffects(list);
        }],
        ['overrides', () => {
          if (rand() < 0.5) store.setOverride(Math.floor(rand() * 300), Math.floor(rand() * 256));
          else store.clearUniverseOverrides(1);
        }],
        ['highlight', () => store.toggleHighlight([pick(flat())])],
        ['undo', () => { if (history.canUndo.value) history.undo(); else markedThisStep = onlyMarked; }],
        ['redo', () => { if (history.canRedo.value) history.redo(); else markedThisStep = onlyMarked; }],
        ['respawn', () => (store.engine as unknown as { host: { respawn(): void } }).host.respawn()],
      ];

      // ── Check ──
      let t = 1000;
      const check = (label: string) => {
        const fixtures = flat();
        // The model is a fixed point of the former full pipeline (after a flush).
        if (!onlyMarked) {
          const staleIds = new Set<string | number>();
          applyEffectGradients(store.effects, fixtures, staleIds);
          expect([...staleIds], `${label}: gradients stale`).toEqual([]);
        }
        // Steps without a flush leave a pending re-bake pending.
        if (!NO_FLUSH.has(stepName) && !markedThisStep) onlyMarked = false;
        markedThisStep = false;
        expect(basesWouldChange(fixtures, store.globalBases), `${label}: bases stale`).toBe(false);
        // Fresh engine B from full packets.
        const b = FakeWorker.fresh();
        const full: [number, Uint8Array][] = [];
        const send = (type: number, data: Uint8Array) => {
          full.push([type, data]);
          expect(b.dispatch(type, data), `${label}: B rejected 0x${type.toString(16)}`).toBeGreaterThanOrEqual(0);
        };
        send(TYPE_LAYOUT_BIN, buildLayoutBin(fixtures).subarray(5));
        // The model never carries cycles now; B's chasers get the former host writes for this packet only.
        expect(fixtures.some(f => f.channels.some(ch => ch.chaserConfig.cycle !== undefined)), `${label}: cycle in the model`).toBe(false);
        applyEffectCyclesReference(store.effects, fixtures);
        const channelsPacket = buildChannelsBin(fixtures);
        for (const f of fixtures) for (const ch of f.channels) delete ch.chaserConfig.cycle;
        send(TYPE_CHAN_BIN, channelsPacket.subarray(5));
        send(TYPE_MODIFIERS_BIN, buildModifiersBin([], fixtures, getManifest).packet.subarray(5));
        send(TYPE_EFFECTS_BIN, buildEffectsBin(store.effects, fixtures, sidebarPatternGroups(store.sceneNodes)).subarray(5));
        const groups = store.groupLevels;
        const map = buildIntensityMap(fixtures, [...groups].map(([key, g]) => ({ key, fixtureIds: g.fixtureIds })));
        send(TYPE_INTENSITY_BIN, map.payload);
        send(TYPE_INTENSITY_FACTORS, encodeIntensityFactors(map.classes, store.masterLevel, groups));
        send(TYPE_OVERRIDES_BIN, encodeOverrides(store.overrideMap));
        const ids = store.highlightedFixtureIds;
        send(TYPE_HIGHLIGHT_BIN, encodeHighlight(ids.size === 0 ? [] : buildHighlightSlots(fixtures.filter(f => ids.has(f.id)))));
        const a = current().engine;
        try {
          for (const dt of [0, 137, 511, 1234]) {
            const time = t + dt;
            for (const e of [a, b]) { e.set_wall_clock(WALL + time); e.render(time, 16); }
            const fa = a.get_dmx_view().slice();
            const fb = b.get_dmx_view().slice();
            if (fa.length !== fb.length || fa.some((v, i) => v !== fb[i])) {
              const i = fa.findIndex((v, k) => v !== fb[k]);
              // Diagnosis: A's packet log replayed (+ one full packet of B) into fresh engines.
              const frameOf = (packets: [number, Uint8Array][]) => {
                const c = FakeWorker.fresh();
                for (const [ty, d] of packets) c.dispatch(ty, d);
                c.set_wall_clock(WALL + time);
                c.render(time, 16);
                const out = c.get_dmx_view().slice();
                c.free();
                return out;
              };
              const same = (x: Uint8Array) => x.length === fb.length && x.every((v, k) => v === fb[k]);
              const log = current().log;
              const replayed = frameOf(log);
              const fixes = full.filter(([ty]) => same(frameOf([...log, full.find(p => p[0] === ty)!]))).map(([ty]) => `0x${ty.toString(16)}`);
              const owner = flat().map(f => [f.id, f.startAddress - 1, f.channels.length] as const).filter(([, s0, n]) => i >= s0 && i < s0 + n).map(([id, s0]) => `${id}+${i - s0}`);
              const assignments = log.flatMap(([ty, d], k) => (ty === 0x15 || ty === 0x1b ? channelEntries(d).filter(([dm]) => dm.includes(i)).map(([, v0]) => `#${k} 0x${ty.toString(16)}=${v0}`) : []));
              const model = flat().flatMap(f => f.channels.map(ch => [f.startAddress - 1 + ch.addressOffset, f.id, ch.chaserConfig.stepValues.join('/'), ch.chaserConfig.isPlaying] as const)).filter(([d]) => d === i);
              throw new Error(`${label}: slot ${i} assigned ${assignments.join(' ')}; model ${JSON.stringify(model)}; replayed log ${same(replayed) ? '= B' : (replayed[i] === fa[i] ? '= A' : 'neither')}; fixed by appending ${fixes.join(',') || 'none'}; slot owners ${owner.join(',')}; log ${log.map((p, k) => `#${k}:0x${p[0].toString(16)}`).join(' ')}. `
                + `${label}: frames differ at t=${time} (length ${fa.length} vs ${fb.length}, first slot ${i}: ${fa[i]} vs ${fb[i]})`);
            }
          }
        }
        finally { b.free(); }
        t += 2000;
        expect(rejected, `${label}: engine A rejected packets`).toEqual([]);
      };

      check('initial');
      const done: string[] = [];
      for (let i = 0; i < 60; i++) {
        const [name, run] = pick(steps);
        done.push(name);
        stepName = name;
        await run();
        await settle();
        check(`step ${i} (${name}; before: ${done.slice(-6, -1).join(', ')})`);
      }
    }, 120_000);
  }
});

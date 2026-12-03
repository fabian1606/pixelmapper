import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { ref } from 'vue';
import { TYPE_INTENSITY_BIN } from '~/utils/connectors/binary-encoder';
import { buildIntensityMap } from '~/utils/engine/intensity';
import { buildScaleProject } from '~/utils/engine/scale-project';
import { serializeProject } from '~/utils/engine/serialize';

/**
 * The master fader's intensity map (0x18, every intensity slot) is built
 * ahead in idle slices while nothing is dimmed: the first master tick below
 * full sends the prebuilt map (no O(channels) pass in the tick, traced as
 * `packet.intensity-map`), identical to a fresh build. After a patch change
 * the prebuilt map is stale and the tick builds it as before.
 */

/** A `dispatch` message posted to the engine worker. */
type Dispatch = { packetType: number; data: Uint8Array };
const dispatched: Dispatch[] = [];
const workers: FakeWorker[] = [];

/** Stand-in for the engine worker: records dispatched packets. */
class FakeWorker {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  constructor() { workers.push(this); }
  postMessage(m: { type: string; packetType?: number; data?: ArrayBuffer }) {
    if (m.type === 'dispatch' && m.packetType !== undefined && m.data) dispatched.push({ packetType: m.packetType, data: new Uint8Array(m.data.slice(0)) });
  }
  terminate() {}
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/** Builds of the map inside dispatches (trace measures) since `t0`. */
function mapBuildsSince(t0: number): number {
  return performance.getEntriesByType('measure').filter(m => m.name === 'packet.intensity-map' && m.startTime >= t0).length;
}

beforeEach(() => {
  vi.resetModules();
  workers.length = 0;
  dispatched.length = 0;
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('Worker', FakeWorker);
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })));
  vi.stubGlobal('useSupabaseClient', () => ({
    auth: { getSession: async () => ({ data: { session: null } }), onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }) },
  }));
  vi.stubGlobal('useSupabaseUser', () => ref(null));
  vi.stubGlobal('useRuntimeConfig', () => ({ public: { supabase: { url: 'http://localhost' } } }));
  vi.stubGlobal('useRouter', () => ({ push: vi.fn() }));
  setActivePinia(createPinia());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('intensity map prewarm', () => {
  it('the first master tick sends the idle-built map; after a patch change it builds again', async () => {
    const { useEngineStore } = await import('~/stores/engine-store');
    const store = useEngineStore();
    const init = store.initEngine();
    for (const w of workers) w.onmessage?.({ data: { type: 'ready' } } as MessageEvent);
    await init;
    store.applyProjectSnapshot(serializeProject(buildScaleProject('strips', 40 * 510), [], {}, []));
    // Idle: the prewarm debounce (1.5 s) and its slices.
    await sleep(2200);

    let t0 = performance.now();
    dispatched.length = 0;
    store.setMasterLevel(0.5);
    await sleep(40);
    const sent = dispatched.filter(d => d.packetType === TYPE_INTENSITY_BIN);
    expect(sent.length).toBe(1);
    expect([...sent[0]!.data]).toEqual([...buildIntensityMap(store.flatFixtures as never, []).payload]);
    expect(mapBuildsSince(t0)).toBe(0);

    // A patch change: the prebuilt map is stale, the next first tick builds it.
    store.setMasterLevel(1);
    await sleep(40);
    const f = store.flatFixtures[3]!;
    f.startAddress += 1;
    store.flushEngineOutput([f]);
    await sleep(40);
    t0 = performance.now();
    dispatched.length = 0;
    store.setMasterLevel(0.4);
    await sleep(40);
    const rebuilt = dispatched.filter(d => d.packetType === TYPE_INTENSITY_BIN);
    expect(rebuilt.length).toBe(1);
    expect([...rebuilt[0]!.data]).toEqual([...buildIntensityMap(store.flatFixtures as never, []).payload]);
    expect(mapBuildsSince(t0)).toBe(1);
  }, 60_000);
});

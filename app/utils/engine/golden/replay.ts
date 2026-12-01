/**
 * Runs a golden scenario: builds every packet from the model with the real
 * builders (`binary-encoder.ts`, `intensity.ts`, `overrides.ts`,
 * `highlight-overlay.ts`), dispatches them into a fresh `WasmEngine` with a
 * fresh `WorkerPluginBridge`, and renders the scenario's time line. Returns
 * the recorded frames and the digest over every rendered frame.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { enginePkgDir } from '~~/scripts/engine-packages';
import {
  buildChannelsBin,
  buildEffectsBin,
  buildLayoutBin,
  buildModifiersBin,
  TYPE_CHAN_BIN,
  TYPE_EFFECTS_BIN,
  TYPE_HIGHLIGHT_BIN,
  TYPE_INTENSITY_BIN,
  TYPE_INTENSITY_FACTORS,
  TYPE_LAYOUT_BIN,
  TYPE_MODIFIERS_BIN,
  TYPE_OVERRIDES_BIN,
} from '~/utils/connectors/binary-encoder';
import { buildHighlightSlots, encodeHighlight } from '~/utils/engine/highlight-overlay';
import { buildIntensityMap, encodeIntensityFactors } from '~/utils/engine/intensity';
import { encodeOverrides } from '~/utils/engine/overrides';
import { withPluginBridge } from '~/utils/observability/preview-core';
import { WorkerPluginBridge, type BridgeEvent } from '~/utils/plugins/worker-bridge';
import { encodeFrame, Fnv64, type GoldenFrame } from './frame-codec';
import { goldenManifest, ROOT, type WasmSource } from './plugins';
import { fullState, renderTimes, WALL_EPOCH_MS, type ModelPatch, type ModelState, type Scenario } from './scenario';

// ── Engine access ───────────────────────────────

/** Directory of the core wasm-pack output. */
const CORE = enginePkgDir('rs-engine-core', ROOT);
/** The core wasm binary. */
export const CORE_WASM = join(CORE, 'rs_engine_core_bg.wasm');
/** True when the core wasm was built. */
export const coreReady = existsSync(CORE_WASM);

/** The subset of the `rs-engine-core` engine API the replay uses. */
interface GoldenEngine {
  reset_clock(bpm: number): void;
  set_bpm_at(bpm: number, atMs: number): void;
  request_speed(speed: number, nowMs: number): void;
  align_beat(tapMs: number, nowMs: number): void;
  set_wall_clock(wallMs: number): void;
  render(timeMs: number, deltaMs: number): void;
  dispatch(packetType: number, data: Uint8Array): number;
  get_dmx_view(): Uint8Array;
  free(): void;
}

/** The loaded core module. */
interface GoldenCore {
  WasmEngine: new () => GoldenEngine;
}

let corePromise: Promise<GoldenCore> | null = null;

/** Loads and initializes the core module once. */
export function loadCore(): Promise<GoldenCore> {
  if (!corePromise) {
    corePromise = (async () => {
      const core = await import(join(CORE, 'rs_engine_core.js'));
      await core.default({ module_or_path: readFileSync(CORE_WASM) });
      return core as unknown as GoldenCore;
    })();
  }
  return corePromise;
}

// ── Packets ─────────────────────────────────────

/** One engine dispatch (payload without the 5-byte frame header for framed packets). */
interface Dispatch {
  type: number;
  data: Uint8Array;
  /** Plugin table to install before a modifiers packet. */
  table?: string[];
}

/** Packets of the model parts named in `patch` (all of them when the fixtures change). */
function packetsFor(state: ModelState, patch: ModelPatch): Dispatch[] {
  const all = 'fixtures' in patch;
  const has = (k: keyof ModelState) => all || k in patch;
  const out: Dispatch[] = [];
  const f = state.fixtures;
  if (all) {
    out.push({ type: TYPE_LAYOUT_BIN, data: buildLayoutBin(f).subarray(5) });
    out.push({ type: TYPE_CHAN_BIN, data: buildChannelsBin(f).subarray(5) });
  }
  if (has('effects') || has('patternGroups')) {
    out.push({ type: TYPE_EFFECTS_BIN, data: buildEffectsBin(state.effects, f, state.patternGroups).subarray(5) });
  }
  if (has('modifiers')) {
    const { packet, plugins } = buildModifiersBin(state.modifiers, f, goldenManifest);
    // Every instance must be encodable (unknown manifests are skipped silently).
    if (plugins.length !== new Set(state.modifiers.map(m => m.plugin)).size) throw new Error('modifier with an unknown plugin');
    out.push({ type: TYPE_MODIFIERS_BIN, data: packet.subarray(5), table: plugins });
  }
  if (has('master') || has('groupLevels')) {
    // Intensity map (slots → class) + one factor per class; group keys by list position.
    const levels = new Map(state.groupLevels.map((g, i) => [`g${i}`, g] as const));
    const { payload, classes } = buildIntensityMap(f, [...levels].map(([key, g]) => ({ key, fixtureIds: g.fixtureIds })));
    out.push({ type: TYPE_INTENSITY_BIN, data: payload });
    out.push({ type: TYPE_INTENSITY_FACTORS, data: encodeIntensityFactors(classes, state.master, levels) });
  }
  if (has('overrides')) out.push({ type: TYPE_OVERRIDES_BIN, data: encodeOverrides(new Map(state.overrides)) });
  if (has('highlightIds')) {
    const ids = new Set(state.highlightIds);
    out.push({ type: TYPE_HIGHLIGHT_BIN, data: encodeHighlight(ids.size === 0 ? [] : buildHighlightSlots(f.filter(x => ids.has(x.id)))) });
  }
  return out;
}

// ── Replay ──────────────────────────────────────

/** Result of one scenario run. */
export interface RunResult {
  /** Recorded frames in time order. */
  frames: GoldenFrame[];
  /** FNV-1a 64 over every rendered frame. */
  digest: string;
  /** Every rendered frame as hex (write-mode sanity checks only). */
  all: string[] | null;
  events: BridgeEvent[];
}

/** Options of `runScenario`. */
export interface RunOptions {
  /** Keep every rendered frame (`RunResult.all`). */
  keepAll?: boolean;
  /** Rewrites the initial state and every model change (write-mode control runs). */
  transform?: (patch: ModelPatch) => ModelPatch;
}

/** Runs `s` through a fresh engine and plugin bridge; plugin wasm from `wasm`. */
export function runScenario(core: GoldenCore, s: Scenario, wasm: WasmSource, opts: RunOptions = {}): RunResult {
  const events: BridgeEvent[] = [];
  const bridge = new WorkerPluginBridge(e => events.push(e));
  const transform = opts.transform ?? ((p: ModelPatch) => p);
  let state = transform(fullState(s.state)) as ModelState;
  // Stable sort: calls at the same time keep their scenario order.
  const actions = [...(s.actions ?? [])]
    .map(a => (a.op === 'state' ? { ...a, patch: transform(a.patch) } : a))
    .sort((a, b) => a.at - b.at);
  // Every plugin the scenario can reach is loaded up front (like a warm worker).
  const hashes = new Set([...state.modifiers, ...actions.flatMap(a => (a.op === 'state' ? a.patch.modifiers ?? [] : []))].map(m => m.plugin));
  for (const h of hashes) bridge.load(h, wasm(h));

  const { times, recorded } = renderTimes(s);
  const frames: GoldenFrame[] = [];
  const all: string[] | null = opts.keepAll ? [] : null;
  const digest = new Fnv64();

  withPluginBridge(bridge, () => {
    const engine = new core.WasmEngine();
    const send = (list: Dispatch[]) => {
      for (const d of list) {
        if (d.table) bridge.setTable(d.table);
        const rc = engine.dispatch(d.type, d.data);
        if (rc < 0) throw new Error(`${s.name}: engine rejected packet type 0x${d.type.toString(16)} (${rc})`);
      }
    };
    try {
      engine.reset_clock(s.bpm);
      send(packetsFor(state, state));
      let next = 0;
      let prev = 0;
      for (const t of times) {
        // Calls scheduled at or before this frame, in time order.
        while (next < actions.length && actions[next]!.at <= t) {
          const a = actions[next++]!;
          if (a.op === 'state') {
            state = { ...state, ...a.patch };
            send(packetsFor(state, a.patch));
          }
          else if (a.op === 'bpm') engine.set_bpm_at(a.bpm, a.at);
          else if (a.op === 'speed') engine.request_speed(a.speed, a.at);
          else engine.align_beat(a.tapMs, a.at);
        }
        engine.set_wall_clock(WALL_EPOCH_MS + t);
        engine.render(t, t - prev);
        prev = t;
        // Copy right away: the view aliases the engine's memory.
        const frame = engine.get_dmx_view().slice();
        digest.u32(frame.length);
        digest.bytes(frame);
        if (recorded.has(t)) frames.push(encodeFrame(t, frame));
        all?.push(Buffer.from(frame).toString('hex'));
      }
    }
    finally {
      engine.free();
    }
  });
  return { frames, digest: digest.hex(), all, events };
}

// @vitest-environment node
/**
 * Golden parity fixtures (ADR 0005 D9): the WASM engine in the browser and
 * the native Rust engine must produce identical DMX for the same input.
 *
 * A fixture (`rs-engine/core/tests/fixtures/parity/<scenario>.json`) is a
 * list of engine calls in order: `reset_clock`, `plugins` (plugin table of
 * the next modifiers packet = `bridge.setTable`), `dispatch` (packet payload
 * without the 5-byte frame header), `set_bpm_at` and `render` (with the full
 * expected `get_dmx_view()` after the call). The plugin modules referenced by
 * the tables live next to them in `plugins/<hex>.wasm`, so both sides replay
 * exactly the same plugin builds.
 *
 * Modes:
 * - verify (default): replays every fixture through a fresh `WasmEngine` and
 *   a fresh `WorkerPluginBridge` (plugins from the fixture dir) and asserts
 *   every rendered frame byte for byte, without `plugin-error` events.
 * - write (`PM_WRITE_PARITY=1`, `bun run gen:parity`): regenerates the
 *   fixtures from the scene builders below with the bundled built-ins from
 *   `public/plugins`, then the verify part runs on the fresh files.
 *
 * Needs `bun run build:wasm` (and `bun run build:plugins` for write mode).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { enginePkgDir } from '~~/scripts/engine-packages';
import type { Channel } from '~/utils/engine/core/channel';
import type { ChannelChaserConfig, ModifierInstance, SpeedConfig } from '~/utils/engine/types';
import {
  buildChannelsBin,
  buildLayoutBin,
  buildModifiersBin,
  TYPE_CHAN_BIN,
  TYPE_LAYOUT_BIN,
  TYPE_MODIFIERS_BIN,
} from '~/utils/connectors/binary-encoder';
import { Beam } from '~/utils/engine/core/beam';
import { Fixture } from '~/utils/engine/core/fixture';
import { WORLD_WIDTH } from '~/utils/engine/constants';
import { createModifier, type ModifierInit } from '~/utils/engine/modifiers';
import { withPluginBridge } from '~/utils/observability/preview-core';
import { BUILTIN_BY_ALIAS } from '~/utils/plugins/builtin-index';
import { getManifest } from '~/utils/plugins/plugin-store';
import { WorkerPluginBridge, type BridgeEvent } from '~/utils/plugins/worker-bridge';

// ── Paths and mode ──────────────────────────────

const ROOT = join(__dirname, '../../..');
const CORE = enginePkgDir('rs-engine-core', ROOT);
const CORE_WASM = join(CORE, 'rs_engine_core_bg.wasm');
const FIXTURE_DIR = join(ROOT, 'rs-engine/core/tests/fixtures/parity');
const FIXTURE_PLUGINS = join(FIXTURE_DIR, 'plugins');
const PUBLIC_PLUGINS = join(ROOT, 'public/plugins');

/** Write mode: regenerate the fixtures before verifying them. */
const WRITE = process.env.PM_WRITE_PARITY === '1';

/** Frames per scenario (16 ms each). */
const FRAMES = 120;
/** Fixed frame time in ms (the worker ticks every 16 ms). */
const FRAME_MS = 16;
/** Frame after which the mid-sequence changes are dispatched. */
const CHANGE_FRAME = 60;

// ── Fixture format ──────────────────────────────

/** One engine call of a fixture (the Rust replayer parses exactly this). */
type Step =
  | { op: 'reset_clock'; bpm: number }
  | { op: 'plugins'; table: string[] }
  | { op: 'dispatch'; type: number; data: string }
  | { op: 'set_bpm_at'; bpm: number; atMs: number }
  | { op: 'render'; timeMs: number; deltaMs: number; dmx: string };

/** A fixture file. */
interface ParityFixture {
  name: string;
  description: string;
  steps: Step[];
}

// ── Engine access ───────────────────────────────

/** The subset of the `rs-engine-core` engine API the replay uses. */
interface ParityEngine {
  reset_clock(bpm: number): void;
  set_bpm_at(bpm: number, atMs: number): void;
  render(timeMs: number, deltaMs: number): void;
  dispatch(packetType: number, data: Uint8Array): number;
  get_dmx_view(): Uint8Array;
  free(): void;
}

/** The loaded core module. */
interface ParityCore {
  WasmEngine: new () => ParityEngine;
}

let corePromise: Promise<ParityCore> | null = null;

/** Loads and initializes the core module once. */
function loadCore(): Promise<ParityCore> {
  if (!corePromise) {
    corePromise = (async () => {
      const core = await import(join(CORE, 'rs_engine_core.js'));
      await core.default({ module_or_path: readFileSync(CORE_WASM) });
      return core as unknown as ParityCore;
    })();
  }
  return corePromise;
}

/** Lowercase hex of bytes. */
function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex');
}

/** Bytes of a hex string. */
function fromHex(hex: string): Uint8Array {
  return new Uint8Array(Buffer.from(hex, 'hex'));
}

/** Result of one replay. */
interface ReplayResult {
  /** DMX hex after every `render` step, in order. */
  frames: string[];
  events: BridgeEvent[];
}

/**
 * Replays `steps` through a fresh engine and a fresh plugin bridge. Every
 * hash referenced by a `plugins` step is loaded up front through `loadWasm`.
 * The `dmx` of `render` steps is ignored (the caller compares).
 */
function replay(core: ParityCore, steps: readonly Step[], loadWasm: (hash: string) => Uint8Array): ReplayResult {
  const events: BridgeEvent[] = [];
  const frames: string[] = [];
  const bridge = new WorkerPluginBridge(e => events.push(e));
  for (const step of steps) {
    if (step.op !== 'plugins') continue;
    for (const hash of step.table) bridge.load(hash, loadWasm(hash));
  }
  withPluginBridge(bridge, () => {
    const engine = new core.WasmEngine();
    try {
      for (const step of steps) {
        switch (step.op) {
          case 'reset_clock':
            engine.reset_clock(step.bpm);
            break;
          case 'plugins':
            bridge.setTable(step.table);
            break;
          case 'dispatch': {
            const rc = engine.dispatch(step.type, fromHex(step.data));
            if (rc < 0) throw new Error(`engine rejected packet type ${step.type} (${rc})`);
            break;
          }
          case 'set_bpm_at':
            engine.set_bpm_at(step.bpm, step.atMs);
            break;
          case 'render':
            engine.render(step.timeMs, step.deltaMs);
            // Copy right away: the view aliases the engine's memory.
            frames.push(toHex(engine.get_dmx_view()));
            break;
        }
      }
    }
    finally {
      engine.free();
    }
  });
  return { frames, events };
}

/** Plugin wasm by hash from a `<hex>.wasm` directory. */
function wasmFrom(dir: string): (hash: string) => Uint8Array {
  return hash => new Uint8Array(readFileSync(join(dir, `${hash.replace(/^sha256:/, '')}.wasm`)));
}

// ── Rig ─────────────────────────────────────────

/** Speed config in beats. */
function beats(beatValue: number, beatOffset = 0): SpeedConfig {
  return { mode: 'beat', timeMs: 1000, beatValue, beatOffset };
}

/** Speed config in milliseconds. */
function millis(timeMs: number): SpeedConfig {
  return { mode: 'time', timeMs, beatValue: 1, beatOffset: 0 };
}

/** A chaser: one value = static scene, several = playing steps. */
function chaser(values: number[], step: SpeedConfig = beats(0.5), fade: SpeedConfig = beats(0.25)): ChannelChaserConfig {
  return {
    stepValues: values,
    stepsCount: values.length,
    activeEditStep: 0,
    isPlaying: values.length > 1,
    stepDuration: step,
    fadeDuration: values.length > 1 ? fade : beats(0),
  };
}

/** One channel at `offset` with its chaser. */
function channel(type: string, offset: number, chaserConfig: ChannelChaserConfig, beamId?: string): Channel {
  const role = type === 'DIMMER' ? 'DIMMER' : 'COLOR';
  return { type, addressOffset: offset, role, colorValue: '#FFFFFF', defaultValue: 0, chaserConfig, ...(beamId ? { beamId } : {}) } as unknown as Channel;
}

/** Chasers of the four DRGB channels of one head. */
interface DrgbChasers {
  dimmer: ChannelChaserConfig;
  red: ChannelChaserConfig;
  green: ChannelChaserConfig;
  blue: ChannelChaserConfig;
}

/** DRGB channels of one head starting at `offset`. */
function drgb(offset: number, c: DrgbChasers, beamId?: string): Channel[] {
  return [
    channel('DIMMER', offset, c.dimmer, beamId),
    channel('RED', offset + 1, c.red, beamId),
    channel('GREEN', offset + 2, c.green, beamId),
    channel('BLUE', offset + 3, c.blue, beamId),
  ];
}

/** Pixels per tube. */
const HEADS = 12;

/**
 * A multi-head DRGB LED tube centered at (x, y), `length` in world units,
 * `rotation` in degrees (patch direction).
 */
function tube(id: string, x: number, y: number, length: number, rotation: number, address: number, c: DrgbChasers): Fixture {
  const f = new Fixture(id, [], address);
  f.name = id;
  f.fixturePosition = { x, y };
  f.rotation = rotation;
  // localX is scaled by 2 × FIXTURE_RADIUS (36 px) in beamWorldPx.
  const pitch = (length * WORLD_WIDTH) / 36 / (HEADS - 1);
  f.beams = Array.from({ length: HEADS }, (_, h) => new Beam(`px-${h}`, (h - (HEADS - 1) / 2) * pitch, 0));
  f.channels = f.beams.flatMap((b, h) => drgb(h * 4, c, b.id));
  return f;
}

/** A single-head DRGB PAR. */
function par(id: string, x: number, y: number, address: number, c: DrgbChasers): Fixture {
  const f = new Fixture(id, drgb(0, c), address);
  f.name = id;
  f.fixturePosition = { x, y };
  return f;
}

/** A plain one-channel dimmer. */
function dimmer(id: string, x: number, y: number, address: number, c: ChannelChaserConfig): Fixture {
  const f = new Fixture(id, [channel('DIMMER', 0, c)], address);
  f.name = id;
  f.fixturePosition = { x, y };
  return f;
}

/**
 * The parity rig (layout order = array order): three tubes along the front,
 * right and back walls, three PARs in corners and two plain dimmers in the
 * middle. Tube dimmers, some colors and the plain dimmers run playing
 * chasers (beat- and time-based), so `scale` outputs see changing bases.
 */
function buildRig(): Fixture[] {
  const full = chaser([255]);
  const pulse = chaser([255, 120, 200, 40], beats(0.5), beats(0.25));
  return [
    tube('tube-front', 0.5, 0.2, 0.6, 0, 1, { dimmer: pulse, red: full, green: chaser([40]), blue: chaser([0]) }),
    tube('tube-right', 0.85, 0.5, 0.4, 90, 49, { dimmer: full, red: chaser([0]), green: chaser([200, 60, 255], beats(1)), blue: full }),
    tube('tube-back', 0.5, 0.8, 0.6, 180, 97, { dimmer: chaser([200]), red: chaser([180]), green: chaser([0]), blue: full }),
    par('par-tl', 0.15, 0.25, 145, { dimmer: full, red: chaser([255, 0, 0], beats(0.75)), green: chaser([0, 255, 0], beats(0.75)), blue: chaser([0, 0, 255], beats(0.75)) }),
    par('par-br', 0.85, 0.85, 149, { dimmer: pulse, red: chaser([255]), green: chaser([128]), blue: chaser([0]) }),
    par('par-bl', 0.15, 0.85, 153, { dimmer: full, red: chaser([60]), green: chaser([0]), blue: chaser([220]) }),
    dimmer('dim-a', 0.3, 0.5, 157, chaser([255, 0, 180], millis(400), millis(150))),
    dimmer('dim-b', 0.7, 0.5, 158, chaser([90, 255], millis(300), millis(0))),
  ];
}

// ── Scenarios ───────────────────────────────────

/** A modifiers re-sync before rendering frame `frame + 1`. */
interface ModifierChange {
  afterFrame: number;
  modifiers: ModifierInstance[];
}

/** A scenario: initial modifier stack and mid-sequence re-syncs. */
interface Scenario {
  name: string;
  description: string;
  bpm: number;
  modifiers: ModifierInstance[];
  changes: ModifierChange[];
}

/** Hash of a built-in by short name (`waveform` → `@pixelmapper/waveform`). */
function builtin(name: string): string {
  const hash = BUILTIN_BY_ALIAS[`@pixelmapper/${name}`];
  if (!hash) throw new Error(`unknown built-in plugin ${name}`);
  return hash;
}

/** Instance of a built-in with manifest defaults; scalar plugins target dimmers. */
function make(name: string, id: string, init: ModifierInit = {}): ModifierInstance {
  const hash = builtin(name);
  const scalar = getManifest(hash)?.signatures[0] === 'scalar';
  return createModifier(hash, { id, ...(scalar ? { targetChannels: ['DIMMER'] } : {}), ...init });
}

/** Copy of `m` with patched fields/params/distribution. */
function patch(m: ModifierInstance, p: { params?: ModifierInstance['params']; mode?: ModifierInstance['distribution']['mode']; speed?: SpeedConfig; blendMode?: ModifierInstance['blendMode']; strength?: number }): ModifierInstance {
  const next = JSON.parse(JSON.stringify(m)) as ModifierInstance;
  if (p.params) next.params = { ...next.params, ...p.params };
  if (p.mode) next.distribution.mode = p.mode;
  if (p.speed) next.speed = p.speed;
  if (p.blendMode) next.blendMode = p.blendMode;
  if (p.strength !== undefined) next.strength = p.strength;
  return next;
}

/** A single-plugin scenario: defaults, then a param/distribution change at CHANGE_FRAME. */
function single(name: string, description: string, init: ModifierInit, change: Parameters<typeof patch>[1]): Scenario {
  const m = make(name, `parity-${name}`, init);
  return { name, description, bpm: 120, modifiers: [m], changes: [{ afterFrame: CHANGE_FRAME, modifiers: [patch(m, change)] }] };
}

/** All scenarios (built on demand: they need the built-in manifests). */
function buildScenarios(): Scenario[] {
  const stackInit = [
    make('waveform', 'stack-wave', { blendMode: 'add', strength: 0.8 }),
    make('noise', 'stack-noise', { blendMode: 'multiply', speed: millis(500) }),
    make('sequencer', 'stack-seq', { blendMode: 'max', strength: 0.6 }),
    make('mirror-runner', 'stack-runner', { blendMode: 'min', speed: beats(2) }),
    make('color-adjust', 'stack-color', { blendMode: 'override', strength: 0.7 }),
    make('corner-wave', 'stack-corner', { blendMode: 'add', strength: 0.5, speed: millis(1200) }),
  ];
  const byId = (id: string) => stackInit.find(m => m.id === id)!;
  const stackChanged = [
    byId('stack-wave'),
    // stack-noise removed; stack-seq keeps its id but runs mirror-runner (plugin replacement).
    make('mirror-runner', 'stack-seq', { blendMode: 'max', strength: 0.6, params: { mirror: 'off' } }),
    byId('stack-runner'),
    byId('stack-color'),
    patch(byId('stack-corner'), { params: { reach: 1.2 } }),
  ];
  return [
    single('waveform', 'waveform defaults (order, beat speed); at frame 60 linear distribution, invert, time speed',
      { speed: beats(1) },
      { mode: 'linear', params: { invert: true }, speed: millis(1500) }),
    single('noise', 'noise defaults (order, time speed); at frame 60 radial distribution, rangeMin 0.2, frequency 0.9',
      { speed: millis(600) },
      { mode: 'radial', params: { rangeMin: 0.2, frequency: 0.9 } }),
    single('sequencer', 'sequencer defaults (order, beat speed); at frame 60 linear distribution, 3x3 steps, transition 0.5',
      { speed: beats(0.5) },
      { mode: 'linear', params: { steps: { groups: 3, steps: 3, cells: [[true, false, false], [false, true, false], [false, false, true]] }, transition: 0.5 } }),
    single('mirror-runner', 'mirror-runner defaults (none, beat speed); at frame 60 frontBack mirror, tail 0.6, reverse (only mode none exists)',
      { speed: beats(2) },
      { params: { mirror: 'frontBack', tail: 0.6, reverse: true } }),
    single('color-adjust', 'color-adjust defaults (shift, linear, time speed); at frame 60 palette mode, alternate arrange, radial distribution',
      { speed: millis(1000) },
      { mode: 'radial', params: { mode: 'palette', arrange: 'alternate' } }),
    single('corner-wave', 'corner-wave defaults (none, beat speed); at frame 60 direction in, 2 sources, spacing 0.4, time speed (only mode none exists)',
      { speed: beats(1) },
      { params: { direction: 'in', sources: 2, spacing: 0.4 }, speed: millis(900) }),
    {
      name: 'stack',
      description: 'all six built-ins with mixed blend modes/strengths at 128 bpm; at frame 60 noise removed, stack-seq swapped to mirror-runner, corner reach 1.2',
      bpm: 128,
      modifiers: stackInit,
      changes: [{ afterFrame: CHANGE_FRAME, modifiers: stackChanged }],
    },
  ];
}

/** Options of `buildSteps` (control runs for the write-mode sanity checks). */
interface StepOptions {
  /** false: dispatch empty modifier packets instead. */
  modifiers: boolean;
  /** false: skip the mid-sequence changes. */
  changes: boolean;
}

/** `plugins` + `dispatch 0x16` pair of a modifier stack (worker `modifiers-sync`). */
function modifierSteps(list: readonly ModifierInstance[], rig: Fixture[]): Step[] {
  const { packet, plugins } = buildModifiersBin(list, rig, getManifest);
  if (plugins.length !== new Set(list.map(m => m.plugin)).size) throw new Error('modifier with an unknown plugin');
  return [
    { op: 'plugins', table: plugins },
    { op: 'dispatch', type: TYPE_MODIFIERS_BIN, data: toHex(packet.subarray(5)) },
  ];
}

/** Steps of a scenario (render `dmx` empty; filled by the replay). */
function buildSteps(s: Scenario, rig: Fixture[], opts: StepOptions = { modifiers: true, changes: true }): Step[] {
  const pick = (list: ModifierInstance[]) => (opts.modifiers ? list : []);
  const steps: Step[] = [
    { op: 'reset_clock', bpm: s.bpm },
    { op: 'dispatch', type: TYPE_LAYOUT_BIN, data: toHex(buildLayoutBin(rig).subarray(5)) },
    { op: 'dispatch', type: TYPE_CHAN_BIN, data: toHex(buildChannelsBin(rig).subarray(5)) },
    ...modifierSteps(pick(s.modifiers), rig),
  ];
  for (let i = 1; i <= FRAMES; i++) {
    const timeMs = i * FRAME_MS;
    steps.push({ op: 'set_bpm_at', bpm: s.bpm, atMs: timeMs });
    steps.push({ op: 'render', timeMs, deltaMs: FRAME_MS, dmx: '' });
    if (!opts.changes) continue;
    for (const c of s.changes) if (c.afterFrame === i) steps.push(...modifierSteps(pick(c.modifiers), rig));
  }
  return steps;
}

/** Serializes a fixture: header pretty-printed, one line per step (stable diffs). */
function serialize(f: ParityFixture): string {
  const steps = f.steps.map(s => `    ${JSON.stringify(s)}`).join(',\n');
  return `{\n  "name": ${JSON.stringify(f.name)},\n  "description": ${JSON.stringify(f.description)},\n  "steps": [\n${steps}\n  ]\n}\n`;
}

/** Index of the first differing byte of two equal-length hex strings (-1 = equal). */
function firstDiff(a: string, b: string): number {
  if (a.length !== b.length) return 0;
  for (let i = 0; i < a.length; i += 2) if (a.slice(i, i + 2) !== b.slice(i, i + 2)) return i / 2;
  return -1;
}

// ── Readiness ───────────────────────────────────

const coreReady = existsSync(CORE_WASM);
/** Built-in wasm present for every built-in (write mode). */
const builtinsReady = Object.values(BUILTIN_BY_ALIAS).every(h => existsSync(join(PUBLIC_PLUGINS, `${h.slice(7)}.wasm`)));
const writing = WRITE && coreReady && builtinsReady;
if (WRITE && !builtinsReady) console.warn('[parity] PM_WRITE_PARITY=1 but public/plugins is incomplete: run `bun run scripts/build-plugins.ts`; not writing fixtures.');
if (WRITE && !coreReady) console.warn('[parity] PM_WRITE_PARITY=1 but the core wasm is missing: run `bun run build:wasm`; not writing fixtures.');

const scenarios = writing ? buildScenarios() : [];
/** Fixture names to verify: the scenarios being written, else the files on disk. */
const fixtureNames = writing
  ? scenarios.map(s => s.name)
  : existsSync(FIXTURE_DIR) ? readdirSync(FIXTURE_DIR).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).sort() : [];

// ── Write mode ──────────────────────────────────

describe.skipIf(!writing)('parity fixtures: write (PM_WRITE_PARITY=1)', () => {
  const rig = buildRig();
  const fromPublic = wasmFrom(PUBLIC_PLUGINS);

  it('prepares the fixture dir (plugins copied, stale files removed)', () => {
    mkdirSync(FIXTURE_PLUGINS, { recursive: true });
    const names = new Set(scenarios.map(s => `${s.name}.json`));
    for (const f of readdirSync(FIXTURE_DIR)) if (f.endsWith('.json') && !names.has(f)) rmSync(join(FIXTURE_DIR, f));
    const used = new Set(scenarios.flatMap(s => [...s.modifiers, ...s.changes.flatMap(c => c.modifiers)].map(m => m.plugin.slice(7))));
    for (const f of readdirSync(FIXTURE_PLUGINS)) if (!used.has(f.replace(/\.wasm$/, ''))) rmSync(join(FIXTURE_PLUGINS, f));
    for (const hex of used) writeFileSync(join(FIXTURE_PLUGINS, `${hex}.wasm`), readFileSync(join(PUBLIC_PLUGINS, `${hex}.wasm`)));
    expect(used.size).toBe(6);
  });

  it.each(scenarios.map(s => [s.name, s] as const))('writes %s', async (_name, s) => {
    const core = await loadCore();
    const steps = buildSteps(s, rig);
    const run = replay(core, steps, fromPublic);
    expect(run.events.filter(e => e.type === 'plugin-error')).toEqual([]);

    // The plugins really ran: output changes over time and differs from the bare rig …
    const bare = replay(core, buildSteps(s, rig, { modifiers: false, changes: false }), fromPublic);
    expect(new Set(run.frames).size).toBeGreaterThan(1);
    const differing = run.frames.filter((f, i) => f !== bare.frames[i]).length;
    expect(differing).toBeGreaterThan(FRAMES / 2);
    // … the modifier contribution itself is not constant (not just the chasers moving) …
    const deltas = new Set(run.frames.map((f, i) => {
      const a = fromHex(f);
      const b = fromHex(bare.frames[i]!);
      return toHex(a.map((v, k) => (v - b[k]! + 256) & 255));
    }));
    expect(deltas.size).toBeGreaterThan(1);
    // … and the mid-sequence change has a visible effect after it.
    const unchanged = replay(core, buildSteps(s, rig, { modifiers: true, changes: false }), fromPublic);
    expect(run.frames.slice(0, CHANGE_FRAME)).toEqual(unchanged.frames.slice(0, CHANGE_FRAME));
    expect(run.frames.slice(CHANGE_FRAME).some((f, i) => f !== unchanged.frames[CHANGE_FRAME + i])).toBe(true);

    // Fill the expected DMX into the render steps and write the file.
    let frame = 0;
    for (const step of steps) if (step.op === 'render') step.dmx = run.frames[frame++]!;
    writeFileSync(join(FIXTURE_DIR, `${s.name}.json`), serialize({ name: s.name, description: s.description, steps }));
  });
});

// ── Verify mode ─────────────────────────────────

describe.skipIf(!coreReady || fixtureNames.length === 0)('parity fixtures: verify', () => {
  const fromFixtures = wasmFrom(FIXTURE_PLUGINS);

  it.each(fixtureNames)('replays %s byte for byte', async (name) => {
    const core = await loadCore();
    const fixture = JSON.parse(readFileSync(join(FIXTURE_DIR, `${name}.json`), 'utf8')) as ParityFixture;
    expect(fixture.name).toBe(name);
    const expected = fixture.steps.filter(s => s.op === 'render').map(s => (s as Extract<Step, { op: 'render' }>).dmx);
    expect(expected.length).toBeGreaterThan(0);

    const run = replay(core, fixture.steps, fromFixtures);
    expect(run.events.filter(e => e.type === 'plugin-error')).toEqual([]);
    expect(run.frames).toHaveLength(expected.length);
    for (let i = 0; i < expected.length; i++) {
      const at = firstDiff(run.frames[i]!, expected[i]!);
      expect(at, `${name}: render step ${i + 1} differs at DMX byte ${at}`).toBe(-1);
    }
  });
});

// @vitest-environment node
/**
 * Effect chaser cycles in the engine (packet 0x17 v8, rs-engine
 * `chaser_cycles.rs`) against the former host pipeline: before, the host
 * wrote each effect's common cycle into every member chaser
 * (`applyEffectCyclesReference`) and re-sent their configs; now the effects
 * packet carries one cycle pair per effect and the engine derives each
 * member's cycle. Two WASM engines get the two pipelines through the same
 * edits (effect list changes, chaser timing deltas, a reorder of the
 * fixtures) on a rig of playing chasers with mixed units, playbacks, step
 * lengths (some not exact in f32) and overlapping effects, and must render
 * identical DMX at times far past every cycle.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { ChannelChaserConfig, ChannelType } from '~/utils/engine/types';
import type { Effect } from './types';
import {
  buildChannelsBin,
  buildEffectsBin,
  buildLayoutBin,
  TYPE_CHAN_BIN,
  TYPE_CHAN_DELTA,
  TYPE_EFFECTS_BIN,
  TYPE_LAYOUT_BIN,
} from '~/utils/connectors/binary-encoder';
import { coreReady, loadCore } from '~/utils/engine/golden/replay';
import { beats, chaser, millis, par } from '~/utils/engine/golden/rig';
import { fx, seg, tex, timing } from '~/utils/engine/golden/effect-builders';
import { seededRandom } from '~/utils/engine/perf-test-helpers';
import { applyEffectCyclesReference } from './effect-cycles-reference';

/** The engine API used here. */
interface Engine {
  reset_clock(bpm: number): void;
  render(t: number, dt: number): void;
  dispatch(type: number, data: Uint8Array): number;
  get_dmx_view(): Uint8Array;
  free(): void;
}

const TYPES: ChannelType[] = ['RED', 'GREEN', 'BLUE', 'DIMMER'];

/** A random chaser: static or playing, beats or ms, any playback, own step lengths. */
function randomChaser(rand: () => number): ChannelChaserConfig {
  const steps = 1 + Math.floor(rand() * 4);
  const values = Array.from({ length: steps }, () => Math.floor(rand() * 256));
  // 0.1 / 0.3 beats and 333.3 ms are not exact in f32 (the sums are f64 in the host).
  const step = rand() < 0.6 ? beats([0.25, 0.5, 1, 0.1, 0.3][Math.floor(rand() * 5)]!) : millis([250, 333.3, 1000][Math.floor(rand() * 3)]!);
  const c = chaser(values, step, rand() < 0.5 ? beats(0.25) : millis(120), {
    playback: (['loop', 'pingpong', 'once-hold'] as const)[Math.floor(rand() * 3)],
    ...(rand() < 0.3 ? { stepLengths: Array.from({ length: steps }, () => [0.5, 1.7, 2, 0.1][Math.floor(rand() * 4)]!) } : {}),
  });
  if (rand() < 0.15) c.isPlaying = false;
  return c;
}

/** A rig of `n` RGB + dimmer pars with random chasers. */
function rig(rand: () => number, n: number): Fixture[] {
  return Array.from({ length: n }, (_, i) => par(`p${i}`, 1 + i * 4, { x: (i % 10) / 10 + 0.05, y: Math.floor(i / 10) / 8 + 0.05 }, TYPES,
    Object.fromEntries(TYPES.map(t => [t, randomChaser(rand)]))));
}

/** Overlapping effects of both categories and units (one without elements: steps only). */
function effects(rand: () => number, fixtures: Fixture[]): Effect[] {
  const ids = () => fixtures.filter(() => rand() < 0.5).map(f => String(f.id));
  return [
    fx('color-beats', 'color', ids(), { motion: [seg('travel', { origin: { x: 0, y: 0.5 }, target: { x: 1, y: 0.5 } })], motionTiming: timing(6.5) }),
    fx('color-ms', 'color', ids(), { texture: [tex('noise')], textureTiming: timing({ mode: 'time', timeMs: 1700 }, 'pingpong') }),
    fx('intensity', 'intensity', ids(), { motion: [seg('travel')], motionTiming: timing(3), texture: [tex('sparkle')], textureTiming: timing(5) }),
    fx('steps-only', 'color', ids(), {}),
  ];
}

/** Engine pair: `old` gets the former host pipeline, `now` the current one. */
class Pair {
  constructor(readonly old: Engine, readonly now: Engine, readonly without: Engine) {}

  /** Sends `type` packets of both pipelines (the third engine: current pipeline minus chaser cycles). */
  full(fixtures: Fixture[], list: Effect[]): void {
    const layout = buildLayoutBin(fixtures).subarray(5);
    for (const e of [this.old, this.now, this.without]) expect(e.dispatch(TYPE_LAYOUT_BIN, layout)).toBeGreaterThanOrEqual(0);
    this.channels(fixtures, list, fixtures, TYPE_CHAN_BIN);
    this.effects(fixtures, list);
  }

  /** Channel configs of `changed`: the old pipeline with the reference cycles written in. */
  channels(fixtures: Fixture[], list: Effect[], changed: Fixture[], type: number): void {
    const plain = buildChannelsBin(changed, type as typeof TYPE_CHAN_BIN).subarray(5);
    applyEffectCyclesReference(list, fixtures);
    // The former host re-sent every chaser whose cycle changed: a full packet covers them.
    const withCycles = buildChannelsBin(fixtures).subarray(5);
    for (const f of fixtures) for (const ch of f.channels) delete ch.chaserConfig.cycle;
    expect(this.old.dispatch(TYPE_CHAN_BIN, withCycles)).toBeGreaterThanOrEqual(0);
    expect(this.now.dispatch(type, plain)).toBeGreaterThanOrEqual(0);
    expect(this.without.dispatch(type, plain)).toBeGreaterThanOrEqual(0);
  }

  /** Effects packets: without chaser cycles (old pipeline) and with them (current). */
  effects(fixtures: Fixture[], list: Effect[]): void {
    expect(this.old.dispatch(TYPE_EFFECTS_BIN, buildEffectsBin(list, fixtures).subarray(5))).toBe(list.length);
    // The cycles may have changed with the effects: the old pipeline re-sends the chasers.
    applyEffectCyclesReference(list, fixtures);
    const withCycles = buildChannelsBin(fixtures).subarray(5);
    for (const f of fixtures) for (const ch of f.channels) delete ch.chaserConfig.cycle;
    expect(this.old.dispatch(TYPE_CHAN_BIN, withCycles)).toBeGreaterThanOrEqual(0);
    expect(this.now.dispatch(TYPE_EFFECTS_BIN, buildEffectsBin(list, fixtures, [], undefined, e => e).subarray(5))).toBe(list.length);
    expect(this.without.dispatch(TYPE_EFFECTS_BIN, buildEffectsBin(list, fixtures).subarray(5))).toBe(list.length);
  }

  /** Renders at `times`; returns how many frames of `without` differed from the old pipeline. */
  compare(label: string, times: number[]): number {
    let differs = 0;
    for (const t of times) {
      for (const e of [this.old, this.now, this.without]) e.render(t, 16);
      const a = this.old.get_dmx_view().slice();
      const b = this.now.get_dmx_view().slice();
      expect([...b], `${label} @ ${t} ms`).toEqual([...a]);
      const c = this.without.get_dmx_view();
      if (c.some((v, i) => v !== a[i])) differs++;
    }
    return differs;
  }
}

describe.skipIf(!coreReady)('effect chaser cycles: engine derivation = former host writes', () => {
  let Core: { WasmEngine: new () => Engine };
  beforeAll(async () => { Core = await loadCore() as unknown as typeof Core; });

  for (const seed of [1, 2, 3]) {
    it(`seed ${seed}: identical DMX through effect, chaser and layout edits`, () => {
      const rand = seededRandom(seed);
      const engines = [new Core.WasmEngine(), new Core.WasmEngine(), new Core.WasmEngine()] as const;
      for (const e of engines) e.reset_clock(120);
      const pair = new Pair(...engines);
      let fixtures = rig(rand, 60);
      let list = effects(rand, fixtures);
      const times = (from: number) => Array.from({ length: 24 }, (_, k) => from + k * 2_377 + Math.floor(rand() * 900));
      let differs = 0;

      pair.full(fixtures, list);
      differs += pair.compare('initial', times(1_000));

      // Effect list edits: one removed, one added (other members, other timing).
      list = [...list.slice(1), fx('late', 'color', fixtures.filter(() => rand() < 0.4).map(f => String(f.id)), { motion: [seg('travel')], motionTiming: timing(9) })];
      pair.effects(fixtures, list);
      differs += pair.compare('effects edited', times(90_000));

      // Chaser timing deltas (members and others).
      const changed = fixtures.filter(() => rand() < 0.3);
      for (const f of changed) for (const ch of f.channels) ch.chaserConfig = randomChaser(rand);
      pair.channels(fixtures, list, changed, TYPE_CHAN_DELTA);
      // The representative steps may have changed: the effects follow (as the store does).
      pair.effects(fixtures, list);
      differs += pair.compare('chasers edited', times(200_000));

      // Reorder (new layout indices → new masks), full packets.
      fixtures = [...fixtures].reverse();
      pair.full(fixtures, list);
      differs += pair.compare('reordered', times(300_000));

      // The rig exercises the cycles: without them the output differs.
      expect(differs).toBeGreaterThan(10);
      for (const e of engines) e.free();
    });
  }
});

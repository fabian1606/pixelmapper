// @vitest-environment node
/**
 * Chunked renders of the JS plugin runtime (twin of
 * rs-engine/core/src/runtime_wasmtime/chunk_tests.rs): a frame with more
 * samples than `chunkSamples` runs as consecutive `pm_render` calls, so any
 * sample count fits the 16 MiB memory cap; the output equals one call, the
 * budget stays one per frame, and the six built-ins render 1M samples.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import binaryen from 'binaryen';
import { describe, expect, it } from 'vitest';
import { CTX, CTX_FIELDS, PluginInstance, PluginTrap, RENDER_CHUNK_SAMPLES, SAMPLE, SAMPLE_FIELDS } from './runtime';
import type { PluginRuntimeOptions } from './runtime';

/** Golden fixture dir: built-in wasm copies and their default params. */
const GOLDEN = join(__dirname, '../../../rs-engine/core/tests/fixtures/golden');

// ── Helpers ──────────────────────────────────────

/**
 * The pure test plugin of the Rust twin: out[i] = p0 + sample[i].x, with
 * `p0` `pm.budget` calls per sample when `budget` is set; `pm_alloc` grows
 * memory as needed.
 */
function purePlugin(budget: boolean): WebAssembly.Module {
  const perSample = budget
    ? `(local.set $k (i32.trunc_f32_u (global.get $p0)))
       (block $bd (loop $bl
         (br_if $bd (i32.eqz (local.get $k)))
         (call $budget)
         (local.set $k (i32.sub (local.get $k) (i32.const 1)))
         (br $bl)))`
    : '';
  const wat = `(module
  (import "env" "memory" (memory 1))
  (import "env" "abort" (func $abort (param i32 i32 i32 i32)))
  (import "pm" "budget" (func $budget))
  (import "pm" "log" (func $log (param i32 i32)))
  (global $heap (mut i32) (i32.const 1024))
  (global $p0 (mut f32) (f32.const 0))
  (func (export "pm_abi_version") (result i32) (i32.const 103))
  (func (export "pm_alloc") (param $b i32) (result i32) (local $p i32) (local $end i32)
    (local.set $p (global.get $heap))
    (local.set $end (i32.add (local.get $p) (local.get $b)))
    (if (i32.gt_u (local.get $end) (i32.mul (memory.size) (i32.const 65536)))
      (then (drop (memory.grow (i32.sub
        (i32.div_u (i32.add (local.get $end) (i32.const 65535)) (i32.const 65536))
        (memory.size))))))
    (global.set $heap (local.get $end))
    (local.get $p))
  (func (export "pm_prepare") (param $ptr i32) (param $n i32)
    (global.set $p0 (f32.load (local.get $ptr))))
  (func (export "pm_render") (param $ctx i32) (param $s i32) (param $n i32) (param $out i32) (local $i i32) (local $k i32)
    (block $done (loop $l
      (br_if $done (i32.ge_u (local.get $i) (local.get $n)))
      ${perSample}
      (f32.store
        (i32.add (local.get $out) (i32.mul (local.get $i) (i32.const 4)))
        (f32.add (global.get $p0)
          (f32.load (i32.add (local.get $s) (i32.mul (local.get $i) (i32.const 80))))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $l))))
)`;
  const mod = binaryen.parseText(wat);
  const bytes = mod.emitBinary();
  mod.dispose();
  return new WebAssembly.Module(new Uint8Array(bytes));
}

/** Scalar context. */
function scalarCtx(): Float32Array {
  const ctx = new Float32Array(CTX_FIELDS);
  ctx[CTX.arity] = 1;
  return ctx;
}

/** `n` samples with x = 0, 1, 2, … */
function xSamples(n: number): Float32Array {
  const s = new Float32Array(n * SAMPLE_FIELDS);
  for (let i = 0; i < n; i++) s[i * SAMPLE_FIELDS + SAMPLE.x] = i;
  return s;
}

/** Renders `n` samples of the pure plugin with `opts`. */
function pureRender(opts: PluginRuntimeOptions, p0: number, n: number, budget = false): Float32Array {
  const inst = PluginInstance.createSync(purePlugin(budget), opts);
  inst.prepare(new Float32Array([p0]));
  return inst.render(scalarCtx(), xSamples(n), n);
}

// ── Pure plugin ──────────────────────────────────

describe('chunked plugin renders (JS runtime)', () => {
  it('fits a million samples into the memory cap', () => {
    const out = pureRender({}, 0.5, 1_000_000);
    for (const i of [0, 16_383, 16_384, 500_000, 999_999]) expect(out[i]).toBe(Math.fround(0.5 + i));
  });

  it('renders chunks identically to one call', () => {
    const whole = pureRender({ chunkSamples: 1 << 20 }, 0.25, 40_000);
    for (const chunk of [1, 7, 4_099, RENDER_CHUNK_SAMPLES]) {
      expect(pureRender({ chunkSamples: chunk }, 0.25, 40_000)).toEqual(whole);
    }
  });

  it('shares one budget per frame across the chunks', () => {
    // 100 samples, chunks of 10: frame budget 50 000 + 2 000 × 100 = 250 000.
    expect(() => pureRender({ chunkSamples: 10 }, 2_500, 100, true)).not.toThrow();
    // Every chunk alone (25 010) stays below the total; the frame does not.
    expect(() => pureRender({ chunkSamples: 10 }, 2_501, 100, true)).toThrow(PluginTrap);
    try {
      pureRender({ chunkSamples: 10 }, 2_501, 100, true);
    }
    catch (err) {
      expect((err as PluginTrap).reason).toBe('budget');
    }
  });
});

// ── Built-in plugins ─────────────────────────────

/** One entry of plugin-params.json. */
interface ParamsEntry { hash: string; signature: string; params: number[] }

/** Deterministic samples spread over the room (as `spread_samples` in the Rust twin). */
function spreadSamples(n: number): Float32Array {
  const s = new Float32Array(n * SAMPLE_FIELDS);
  for (let i = 0; i < n; i++) {
    const o = i * SAMPLE_FIELDS;
    const col = i % 1000, row = Math.floor(i / 1000);
    s[o + SAMPLE.x] = col / 1000;
    s[o + SAMPLE.y] = row / 1000;
    s[o + SAMPLE.u] = col / 999;
    s[o + SAMPLE.v] = row / 999;
    s[o + SAMPLE.groupIndex] = Math.floor(i / 170);
    s[o + SAMPLE.groupCount] = Math.ceil(n / 170);
    s[o + SAMPLE.headIndex] = i % 170;
    s[o + SAMPLE.headCount] = 170;
    s[o + SAMPLE.seed] = Math.imul(i, 2654435761) & 0xffffff;
    s[o + SAMPLE.spatial] = col / 1000;
    s[o + SAMPLE.rank] = i % 64;
    s[o + SAMPLE.distGroup] = -1;
    for (let c = 0; c < 3; c++) s[o + SAMPLE.base0 + c] = ((i * 7 + c * 13) % 256) / 255;
  }
  return s;
}

describe('built-in plugins at 1M samples (JS runtime)', () => {
  const { plugins } = JSON.parse(readFileSync(join(GOLDEN, 'plugin-params.json'), 'utf8')) as { plugins: ParamsEntry[] };
  const samples = spreadSamples(1_000_000);

  it.each(plugins.map(p => [p.hash, p] as const))('%s renders one 1M-sample frame', (_hash, p) => {
    const wasm = readFileSync(join(GOLDEN, 'plugins', `${p.hash.replace(/^sha256:/, '')}.wasm`));
    const module = new WebAssembly.Module(new Uint8Array(wasm));
    const arity = p.signature === 'rgb' ? 3 : p.signature === 'panTilt' ? 2 : 1;
    const ctx = new Float32Array(CTX_FIELDS);
    ctx[CTX.arity] = arity;
    ctx[CTX.timeMs] = 1234;
    ctx[CTX.beatTime] = 2.5;
    ctx[CTX.bpm] = 120;
    ctx[CTX.phaseSpeed] = 0.5;
    ctx[CTX.timePhase] = 1.25;
    ctx[CTX.rankCount] = 64;
    ctx[CTX.spread] = 1;
    ctx[CTX.handleEndX] = 1;
    ctx[CTX.worldAspect] = 1;
    ctx[CTX.worldDepth] = 1;
    ctx[CTX.metersPerUnit] = 12;
    const run = (chunkSamples: number, count: number) => {
      const inst = PluginInstance.createSync(module, { chunkSamples });
      inst.prepare(new Float32Array(p.params));
      return inst.render(ctx, samples, count);
    };
    const a = run(RENDER_CHUNK_SAMPLES, 1_000_000);
    expect(a.every(Number.isFinite)).toBe(true);
    // Other chunk boundaries give bit-identical output (first 100k samples).
    const b = run(4_099, 100_003);
    expect(new Uint32Array(b.buffer)).toEqual(new Uint32Array(a.buffer, 0, b.length));
  }, 60_000);
});

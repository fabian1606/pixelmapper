// @vitest-environment node
/**
 * Runtime choice of `buildPackage` (`compile.ts` / `alloc-scan.ts`): a plugin
 * whose `pm_render` and `pm_prepare` cannot allocate is built on the
 * `minimal` AssemblyScript runtime (no shadow stack), every other plugin on
 * `incremental` exactly as before; both render the same values.
 */
import { describe, expect, it } from 'vitest';
import { buildPackage, compile, CTX, CTX_FIELDS, exportNeverAllocates, instrument, PluginInstance, SAMPLE, SAMPLE_FIELDS, type ContentPluginManifest } from './index';

/** Minimal valid manifest. */
const MANIFEST: ContentPluginManifest = {
  schema: 1,
  kind: 'modifier',
  alias: '@test/runtime-choice',
  name: 'Runtime choice',
  version: '1.0.0',
  apiVersion: '^1.0.0',
  description: 'Test plugin for the runtime choice.',
  signatures: ['scalar'],
  output: 'scale',
  params: [{ key: 'amount', type: 'number', min: 0, max: 1, default: 1, label: 'Amount' }],
};

/** A modifier with the given prepare / render bodies. */
const mod = (prepare: string, render: string) => `
import { Modifier, Frame, Sample, Out, Params, register } from "@pixelmapper/plugin-sdk";
class M extends Modifier {
  amount: f32 = 1;
  list: Array<f32> = [];
  prepare(p: Params): void { this.amount = p.get(0); ${prepare} }
  render(ctx: Frame, s: Sample, out: Out): void { ${render} }
}
register(new M());
`;

/** No allocation after start-up. */
const PURE = mod('', 'out.set(0, Mathf.abs(Mathf.sin(s.spatial * 6.0 + ctx.timePhase)) * this.amount);');
/** Allocates an array per sample. */
const RENDER_ALLOCATES = mod('', 'const a = new Array<f32>(3); a[1] = s.spatial; out.set(0, a[1] * this.amount);');
/** Allocates in prepare. */
const PREPARE_ALLOCATES = mod('this.list = [this.amount, 0.5];', 'out.set(0, this.list[0] * s.spatial);');

/** The instrumented module of one runtime (what `buildPackage` would emit). */
async function variant(source: string, runtime: 'incremental' | 'minimal'): Promise<Uint8Array> {
  const { wasm } = await compile({ files: { 'modifier.ts': source }, runtime });
  return instrument(wasm!).wasm;
}

/** 2,000 samples rendered by a module (spatial 0–1, base 0.5). */
async function render(wasm: Uint8Array): Promise<Float32Array> {
  const p = await PluginInstance.create(new WebAssembly.Module(new Uint8Array(wasm)));
  p.prepare(new Float32Array([0.75]));
  const count = 2000;
  const samples = new Float32Array(count * SAMPLE_FIELDS);
  for (let i = 0; i < count; i++) {
    samples[i * SAMPLE_FIELDS + SAMPLE.spatial] = i / count;
    samples[i * SAMPLE_FIELDS + SAMPLE.base0] = 0.5;
  }
  const ctx = new Float32Array(CTX_FIELDS);
  ctx[CTX.arity] = 1;
  ctx[CTX.timePhase] = 0.3;
  return p.render(ctx, samples, count);
}

describe('runtime choice', () => {
  it('the scan finds allocation in render and prepare paths, and none in a pure plugin', async () => {
    const pure = await variant(PURE, 'minimal');
    expect(exportNeverAllocates(pure, 'pm_render')).toBe(true);
    expect(exportNeverAllocates(pure, 'pm_prepare')).toBe(true);
    // The allocator itself is found (host buffers go through it).
    expect(exportNeverAllocates(pure, 'pm_alloc')).toBe(false);
    expect(exportNeverAllocates(await variant(RENDER_ALLOCATES, 'minimal'), 'pm_render')).toBe(false);
    expect(exportNeverAllocates(await variant(PREPARE_ALLOCATES, 'minimal'), 'pm_prepare')).toBe(false);
    expect(exportNeverAllocates(pure, 'no_such_export')).toBe(false);
  });

  it('builds allocation-free plugins on minimal, others exactly as before on incremental', async () => {
    const build = async (source: string) => (await buildPackage(MANIFEST, { 'modifier.ts': source })).pkg!.wasm;
    expect(await build(PURE)).toEqual(await variant(PURE, 'minimal'));
    expect(await build(RENDER_ALLOCATES)).toEqual(await variant(RENDER_ALLOCATES, 'incremental'));
    expect(await build(PREPARE_ALLOCATES)).toEqual(await variant(PREPARE_ALLOCATES, 'incremental'));
  });

  it('both runtimes render the same values', async () => {
    for (const source of [PURE, RENDER_ALLOCATES, PREPARE_ALLOCATES]) {
      const [a, b] = await Promise.all([render(await variant(source, 'incremental')), render(await variant(source, 'minimal'))]);
      expect(Array.from(b)).toEqual(Array.from(a));
    }
  });
});

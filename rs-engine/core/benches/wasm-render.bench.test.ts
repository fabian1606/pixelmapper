// @vitest-environment node
/**
 * WASM render benchmark (the web engine's single-thread path, as the worker
 * runs it): the real `rs-engine-core` WASM build in Node / Bun, packets from
 * the real builders, plugins through the real `WorkerPluginBridge` (the JS
 * plugin runtime of the worker). Measures `WasmEngine.render` per frame
 * (mean / p50 / p99 / max, nearest rank) at 100k–1M channels for:
 * - `chasers-own`: every channel its own playing chaser (RGB pixel strips),
 * - `+waveform`: plus one scalar built-in plugin on every channel,
 * - `+color-adjust`: plus one rgb built-in plugin on every pixel,
 * plus the dispatch time of the layout and channels packets.
 *
 * Opt-in (minutes at 1M): `PM_WASM_BENCH=1 bunx vitest run --config rs-engine/core/benches/vitest.config.ts`
 * Env: `PM_WASM_SIZES` (default `100k,250k,500k,1M`), `PM_WASM_FRAMES` (default 60).
 * Needs `bun run build:wasm` and `bun run build:plugins`. Results: architecture/performance-baseline.md.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { enginePkgDir } from '~~/scripts/engine-packages';
import type { ModifierInstance } from '~/utils/engine/types';
import { buildChannelsBin, buildLayoutBin, buildModifiersBin, ENGINE_FRAME_HEADER, TYPE_CHAN_BIN, TYPE_LAYOUT_BIN, TYPE_MODIFIERS_BIN } from '~/utils/connectors/binary-encoder';
import { createModifier } from '~/utils/engine/modifiers';
import { buildScaleFixtures } from '~/utils/engine/scale-scenario';
import { withPluginBridge } from '~/utils/observability/preview-core';
import { BUILTIN_BY_ALIAS } from '~/utils/plugins/builtin-index';
import { getManifest } from '~/utils/plugins/plugin-store';
import { WorkerPluginBridge } from '~/utils/plugins/worker-bridge';

// ── Settings ────────────────────────────────────

const ROOT = join(__dirname, '../../..');
const CORE = enginePkgDir('rs-engine-core', ROOT);
const PUBLIC_PLUGINS = join(ROOT, 'public/plugins');
const ENABLED = process.env.PM_WASM_BENCH === '1';
/** Frame interval of the worker tick (ms). */
const TICK_MS = 16;
/** Unmeasured frames per case. */
const WARMUP = 3;
/** Max measured frames per case; slow cases get fewer (about 4 s each). */
const FRAMES = Number(process.env.PM_WASM_FRAMES ?? 60);
const BUDGET_MS = 4000;

/** `100k`, `1M`, `65000` → channel count. */
function parseSize(s: string): number {
  const m = /^([\d.]+)([kKmM]?)$/.exec(s.trim());
  if (!m) throw new Error(`bad size ${s}`);
  return Math.round(Number(m[1]) * (m[2] === '' ? 1 : /k/i.test(m[2]!) ? 1e3 : 1e6));
}
const SIZES = (process.env.PM_WASM_SIZES ?? '100k,250k,500k,1M').split(',').map(parseSize);

// ── Helpers ─────────────────────────────────────

/** Minimal surface of the WASM engine used here. */
interface WasmEngine {
  dispatch(type: number, data: Uint8Array): number;
  render(timeMs: number, deltaMs: number): void;
  reset_clock(bpm: number): void;
  free(): void;
}

/** mean / p50 / p99 / max of `ms` (nearest rank). */
function stats(ms: number[]): string {
  const s = [...ms].sort((a, b) => a - b);
  const pct = (q: number) => s[Math.min(s.length, Math.max(1, Math.ceil(s.length * q))) - 1]!;
  const mean = s.reduce((a, b) => a + b, 0) / s.length;
  return `${mean.toFixed(2)} / ${pct(0.5).toFixed(2)} / ${pct(0.99).toFixed(2)} / ${s[s.length - 1]!.toFixed(2)}`;
}

/** Renders warm-up frames, then up to FRAMES frames; returns the cell text. */
function measure(engine: WasmEngine, start: number): string {
  let t = start;
  const frame = () => {
    const t0 = performance.now();
    engine.render(t, TICK_MS);
    t += TICK_MS;
    return performance.now() - t0;
  };
  let warm = 0;
  for (let i = 0; i < WARMUP; i++) warm += frame();
  const n = Math.max(5, Math.min(FRAMES, Math.floor(BUDGET_MS / Math.max(warm / WARMUP, 0.01))));
  return stats(Array.from({ length: n }, frame));
}

/** Modifier on every pixel / channel with a built-in plugin (default params). */
function builtin(name: string, id: string): ModifierInstance {
  const hash = BUILTIN_BY_ALIAS[`@pixelmapper/${name}`]!;
  const scalar = getManifest(hash)?.signatures[0] === 'scalar';
  return createModifier(hash, { id, ...(scalar ? { targetChannels: ['RED', 'GREEN', 'BLUE'] } : {}) });
}

// ── Benchmark ───────────────────────────────────

const ready = existsSync(join(CORE, 'rs_engine_core_bg.wasm'))
  && Object.values(BUILTIN_BY_ALIAS).every(h => existsSync(join(PUBLIC_PLUGINS, `${h.slice(7)}.wasm`)));

describe.skipIf(!ENABLED || !ready)('WASM render benchmark (single thread, JS plugin bridge)', () => {
  it('renders the scale cases at every size', async () => {
    const core = await import(join(CORE, 'rs_engine_core.js'));
    await core.default({ module_or_path: readFileSync(join(CORE, 'rs_engine_core_bg.wasm')) });
    const rows: string[] = [];
    for (const n of SIZES) {
      const fixtures = buildScaleFixtures({ channels: n, variant: 'own-playing' });
      const bridge = new WorkerPluginBridge(e => {
        if (e.type === 'plugin-error') throw new Error(`plugin error: ${JSON.stringify(e)}`);
      });
      withPluginBridge(bridge, () => {
        const engine = new core.WasmEngine() as WasmEngine;
        try {
          engine.reset_clock(120);
          const layout = buildLayoutBin(fixtures).subarray(ENGINE_FRAME_HEADER);
          const chans = buildChannelsBin(fixtures).subarray(ENGINE_FRAME_HEADER);
          let t0 = performance.now();
          expect(engine.dispatch(TYPE_LAYOUT_BIN, layout)).toBe(fixtures.length);
          const layoutMs = performance.now() - t0;
          t0 = performance.now();
          expect(engine.dispatch(TYPE_CHAN_BIN, chans)).toBeGreaterThan(0);
          const chanMs = performance.now() - t0;
          rows.push(`| ${n} | dispatch layout / channels | ${layoutMs.toFixed(0)} / ${chanMs.toFixed(0)} ms |`);
          rows.push(`| ${n} | chasers-own | ${measure(engine, 1000)} |`);
          const mods: ModifierInstance[] = [];
          for (const [name, label] of [['waveform', '+waveform (scalar, every channel)'], ['color-adjust', '+color-adjust (rgb, every pixel)']] as const) {
            mods.push(builtin(name, `bench-${name}`));
            const { packet, plugins } = buildModifiersBin(mods, fixtures, getManifest);
            for (const hash of plugins) {
              if (!bridge.has(hash)) bridge.load(hash, new Uint8Array(readFileSync(join(PUBLIC_PLUGINS, `${hash.slice(7)}.wasm`))));
            }
            bridge.setTable(plugins);
            expect(engine.dispatch(TYPE_MODIFIERS_BIN, packet.subarray(ENGINE_FRAME_HEADER))).toBeGreaterThanOrEqual(0);
            rows.push(`| ${n} | ${label} | ${measure(engine, 5000)} |`);
          }
        }
        finally {
          engine.free();
        }
      });
      process.stderr.write(`${rows.slice(-4).join('\n')}\n`);
    }
    process.stderr.write(`\n| channels | case | render ms: mean / p50 / p99 / max |\n|---|---|---|\n${rows.join('\n')}\n`);
  });
});

// @vitest-environment node
/**
 * Golden frames, TS side (rs-engine/core/tests/fixtures/golden/README.md).
 *
 * Scenarios (`golden/scenarios-*.ts`) are app model objects (fixtures,
 * effects, modifier instances, intensity, overrides, highlight) plus a time
 * line of engine calls. Every run builds the packets from the model with
 * the real builders and renders them in the real WASM engine with the JS
 * plugin bridge; only the resulting frames are compared, so packet formats,
 * the render loop and caching may change freely while the output may not.
 *
 * Modes:
 * - verify (default): compares every recorded frame and each scenario's
 *   digest with `ts/<group>.json`; plugins come from the golden dir only.
 * - write (`PM_WRITE_GOLDEN=1`): rewrites `ts/*.json`, `plugins/` and
 *   `plugin-params.json` from the bundled built-ins after sanity checks,
 *   then the verify part runs on the fresh files. Only for intended
 *   behaviour changes.
 *
 * Needs `bun run build:wasm` (skips without the core wasm).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { frameMismatch, serializeGolden, type GoldenFile, type GoldenScenario } from './golden/frame-codec';
import { pluginParams, serializePluginParams } from './golden/plugin-params';
import { BUILTIN_NAMES, builtin, GOLDEN_DIR, GOLDEN_PLUGINS, hashHex, PROBE_WASM, PUBLIC_PLUGINS, wasmFrom } from './golden/plugins';
import { coreReady, loadCore, runScenario } from './golden/replay';
import { sanityProblems } from './golden/sanity';
import type { ScenarioGroup } from './golden/scenario';
import { chaserScenarios } from './golden/scenarios-chasers';
import { effectScenarios } from './golden/scenarios-effects';
import { modifierRig, modifierScenarios } from './golden/scenarios-modifiers';
import { outputScenarios } from './golden/scenarios-output';

// ── Mode ────────────────────────────────────────

/** Write mode: regenerate the golden files before verifying them. */
const WRITE = process.env.PM_WRITE_GOLDEN === '1';
/** `ts/<group>.json`. */
const TS_DIR = join(GOLDEN_DIR, 'ts');

/** Every built-in present in public/plugins (write mode). */
const builtinsReady = BUILTIN_NAMES.every(n => existsSync(join(PUBLIC_PLUGINS, `${hashHex(builtin(n))}.wasm`)));
const writing = WRITE && coreReady && builtinsReady && existsSync(PROBE_WASM);
if (WRITE && !writing) console.warn('[golden] PM_WRITE_GOLDEN=1 but the core wasm, public/plugins or probe.wasm is missing: not writing.');

/** All scenario groups (built on demand: modifiers need the built-in manifests). */
const groups: ScenarioGroup[] = coreReady ? [chaserScenarios(), effectScenarios(), modifierScenarios(), outputScenarios()] : [];
const cases = groups.flatMap(g => g.scenarios.map(s => [`${g.group}/${s.name}`, g.group, s] as const));

/** Reads `ts/<group>.json`, or null. */
function readGroup(group: string): GoldenFile | null {
  const file = join(TS_DIR, `${group}.json`);
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as GoldenFile : null;
}

// ── Write mode ──────────────────────────────────

describe.skipIf(!writing)('golden frames: write (PM_WRITE_GOLDEN=1)', () => {
  const fromPublic = wasmFrom(PUBLIC_PLUGINS);

  it('copies the built-ins and writes plugin-params.json', () => {
    mkdirSync(GOLDEN_PLUGINS, { recursive: true });
    mkdirSync(TS_DIR, { recursive: true });
    const used = new Set(BUILTIN_NAMES.map(n => hashHex(builtin(n))));
    for (const f of readdirSync(GOLDEN_PLUGINS)) if (!used.has(f.replace(/\.wasm$/, ''))) rmSync(join(GOLDEN_PLUGINS, f));
    for (const hex of used) writeFileSync(join(GOLDEN_PLUGINS, `${hex}.wasm`), readFileSync(join(PUBLIC_PLUGINS, `${hex}.wasm`)));
    writeFileSync(join(GOLDEN_DIR, 'plugin-params.json'), serializePluginParams(pluginParams(modifierRig())));
    // Stale group files go away.
    const names = new Set(groups.map(g => `${g.group}.json`));
    for (const f of readdirSync(TS_DIR)) if (!names.has(f)) rmSync(join(TS_DIR, f));
  });

  it.each(groups.map(g => [g.group, g] as const))('records %s', async (_name, g) => {
    const core = await loadCore();
    const scenarios: GoldenScenario[] = [];
    const problems: string[] = [];
    for (const s of g.scenarios) {
      const run = runScenario(core, s, fromPublic, { keepAll: true });
      problems.push(...sanityProblems(core, s, fromPublic, run).map(p => `${s.name}: ${p}`));
      scenarios.push({ name: s.name, description: s.description, frames: run.frames, digest: run.digest });
    }
    expect(problems).toEqual([]);
    writeFileSync(join(TS_DIR, `${g.group}.json`), serializeGolden({ source: 'ts', scenarios }));
  }, 300_000);
});

// ── Verify mode ─────────────────────────────────

describe.skipIf(!coreReady)('golden frames: verify', () => {
  const fromGolden = wasmFrom(GOLDEN_PLUGINS);

  it.each(cases)('%s', async (_id, group, s) => {
    const file = readGroup(group);
    expect(file, `ts/${group}.json missing: run PM_WRITE_GOLDEN=1 (only for intended behaviour changes)`).not.toBeNull();
    const golden = file!.scenarios.find(x => x.name === s.name);
    expect(golden, `${s.name} missing in ts/${group}.json`).toBeDefined();

    const run = runScenario(await loadCore(), s, fromGolden);
    expect(run.events.filter(e => e.type === 'plugin-error')).toEqual([]);
    expect(run.frames.map(f => f.t), `${s.name}: recorded times`).toEqual(golden!.frames.map(f => f.t));
    for (let i = 0; i < golden!.frames.length; i++) {
      const problem = frameMismatch(golden!.frames[i]!, run.frames[i]!);
      expect(problem, `${s.name}: ${problem}`).toBeNull();
    }
    expect(run.digest, `${s.name}: digest over all rendered frames`).toBe(golden!.digest);
  });

  it('has no stale scenarios in the golden files', () => {
    for (const g of groups) {
      const recorded = readGroup(g.group)?.scenarios.map(s => s.name) ?? [];
      expect(recorded, `ts/${g.group}.json`).toEqual(g.scenarios.map(s => s.name));
    }
  });
});

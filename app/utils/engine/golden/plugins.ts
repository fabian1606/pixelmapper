/**
 * Plugins of the golden scenarios: the six bundled built-ins (real wasm
 * through the JS bridge) and the deterministic probe plugin
 * (`rs-engine/core/tests/fixtures/golden/probe.wat`) with synthetic
 * manifests, one per output mode. The probe manifests exist only here:
 * they are handed to `buildModifiersBin` through its `getManifest`
 * argument, never registered in the plugin store.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ContentPluginManifest } from '@pixelmapper/plugin-toolchain/types';
import type { ModifierInstance, Signature } from '~/utils/engine/types';
import { createDistribution } from '~/utils/engine/distribution/create';
import { createModifier, type ModifierInit } from '~/utils/engine/modifiers';
import { BUILTIN_BY_ALIAS } from '~/utils/plugins/builtin-index';
import { getManifest } from '~/utils/plugins/plugin-store';

// ── Paths ───────────────────────────────────────

/** Repository root (this file lives in app/utils/engine/golden). */
export const ROOT = join(__dirname, '../../../..');
/** Golden fixture dir shared with the Rust side. */
export const GOLDEN_DIR = join(ROOT, 'rs-engine/core/tests/fixtures/golden');
/** Built-in copies used in verify mode. */
export const GOLDEN_PLUGINS = join(GOLDEN_DIR, 'plugins');
/** The bundled built-ins (write mode only). */
export const PUBLIC_PLUGINS = join(ROOT, 'public/plugins');
/** The compiled probe plugin. */
export const PROBE_WASM = join(GOLDEN_DIR, 'probe.wasm');

// ── Built-ins ───────────────────────────────────

/** Short names of the six built-ins (`@pixelmapper/<name>`). */
export const BUILTIN_NAMES = ['color-adjust', 'corner-wave', 'mirror-runner', 'noise', 'sequencer', 'waveform'] as const;
export type BuiltinName = (typeof BUILTIN_NAMES)[number];

/** Content hash of a built-in by short name. */
export function builtin(name: BuiltinName): string {
  const hash = BUILTIN_BY_ALIAS[`@pixelmapper/${name}`];
  if (!hash) throw new Error(`unknown built-in plugin ${name}`);
  return hash;
}

/** Hex part of a `sha256:<hex>` hash. */
export function hashHex(hash: string): string {
  return hash.replace(/^sha256:/, '');
}

/**
 * Instance of a built-in with manifest defaults and a fixed id (keys and
 * seeds derive from it); scalar built-ins target dimmers unless `init` says
 * otherwise.
 */
export function builtinModifier(name: BuiltinName, id: string, init: ModifierInit = {}): ModifierInstance {
  const hash = builtin(name);
  const scalar = getManifest(hash)?.signatures[0] === 'scalar';
  return createModifier(hash, { id, ...(scalar ? { targetChannels: ['DIMMER'] } : {}), ...init });
}

// ── Probe ───────────────────────────────────────

/** Output modes of the probe manifests. */
export type ProbeOutput = ContentPluginManifest['output'];

/** Table hash of the probe manifest with output `output` (all load probe.wasm). */
export function probeHash(output: ProbeOutput): string {
  return `golden-probe:${output}`;
}

/** Synthetic probe manifest: params p0 offset, p1 scale, p2 bias (probe.wat). */
function probeManifest(output: ProbeOutput): ContentPluginManifest {
  // Bipolar defaults to the probe's bipolar range (p1 = 2, p2 = −1).
  const bipolar = output === 'bipolar';
  return {
    schema: 1,
    kind: 'modifier',
    alias: `@golden/probe-${output}`,
    name: `Golden probe (${output})`,
    version: '1.0.0',
    apiVersion: '^1.3.0',
    description: 'Deterministic test-only modifier (golden frames).',
    signatures: ['scalar', 'rgb', 'panTilt'],
    output,
    params: [
      { key: 'p0', type: 'number', label: 'Offset', default: 0, min: -4, max: 4 },
      { key: 'p1', type: 'number', label: 'Scale', default: bipolar ? 2 : 1, min: -4, max: 4 },
      { key: 'p2', type: 'number', label: 'Bias', default: bipolar ? -1 : 0, min: -4, max: 4 },
    ],
  } as ContentPluginManifest;
}

const PROBE_MANIFESTS = new Map<string, ContentPluginManifest>(
  (['bipolar', 'absolute', 'scale'] as const).map(o => [probeHash(o), probeManifest(o)]),
);

/** Probe instance options. */
export interface ProbeInit extends Omit<ModifierInit, 'signature'> {
  signature?: Signature;
}

/** Probe instance with a fixed id (no plugin-store lookup). */
export function probeModifier(output: ProbeOutput, id: string, init: ProbeInit = {}): ModifierInstance {
  const manifest = PROBE_MANIFESTS.get(probeHash(output))!;
  const defaults = Object.fromEntries(manifest.params.map(p => [p.key, p.default]));
  const { distribution, params, ...rest } = init;
  return {
    id,
    plugin: probeHash(output),
    signature: 'scalar',
    targetChannels: [],
    blendMode: 'add',
    strength: 1,
    speed: { mode: 'beat', timeMs: 2000, beatValue: 1, beatOffset: 0 },
    ...rest,
    distribution: createDistribution(distribution),
    params: { ...defaults, ...(params ?? {}) },
  };
}

/** Manifest lookup of the scenarios: built-ins from the store, probes from here. */
export function goldenManifest(hash: string): ContentPluginManifest | undefined {
  return PROBE_MANIFESTS.get(hash) ?? getManifest(hash);
}

// ── Wasm sources ────────────────────────────────

/** Loads the wasm of a table hash. */
export type WasmSource = (hash: string) => Uint8Array;

/** Plugin wasm from `dir/<hex>.wasm`; probe hashes from probe.wasm. */
export function wasmFrom(dir: string): WasmSource {
  return (hash) => {
    const file = PROBE_MANIFESTS.has(hash) ? PROBE_WASM : join(dir, `${hashHex(hash)}.wasm`);
    if (!existsSync(file)) throw new Error(`plugin wasm missing: ${file}`);
    return new Uint8Array(readFileSync(file));
  };
}

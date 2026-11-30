/**
 * `plugin-params.json` for the Rust golden side: per built-in its alias,
 * hash, signature, manifest output mode and the param vector a default
 * instance sends (`encodeParams` exactly as `buildModifiersBin` calls it,
 * with the distribution ticks of `rig`).
 */
import { encodeParams } from '@pixelmapper/plugin-toolchain/params';
import type { Fixture } from '~/utils/engine/core/fixture';
import { buildModifiersBin } from '~/utils/connectors/binary-encoder';
import { resolveDistribution } from '~/utils/engine/distribution/resolve';
import { getManifest } from '~/utils/plugins/plugin-store';
import { BUILTIN_NAMES, builtin, builtinModifier } from './plugins';

/** One entry of `plugin-params.json`. */
export interface PluginParamsEntry {
  alias: string;
  hash: string;
  signature: string;
  output: string;
  params: number[];
}

/**
 * Entries for all six built-ins. Throws when the packet of a default
 * instance does not end with exactly this vector (u16 count + f32s), i.e.
 * when the file would not match what the app sends.
 */
export function pluginParams(rig: Fixture[]): { plugins: PluginParamsEntry[] } {
  const plugins = BUILTIN_NAMES.map((name) => {
    const hash = builtin(name);
    const manifest = getManifest(hash)!;
    const m = builtinModifier(name, `params-${name}`);
    const params = encodeParams(manifest.params, m.params, { ticks: resolveDistribution(m, rig).ticks });
    // Cross-check against the real packet: its tail is `u16 nParams; f32[] params`.
    const { packet } = buildModifiersBin([m], rig, getManifest);
    const tail = new DataView(packet.buffer, packet.byteOffset + packet.length - params.length * 4 - 2);
    if (tail.getUint16(0, true) !== params.length) throw new Error(`${name}: param count differs from the packet`);
    params.forEach((v, i) => {
      if (!Object.is(tail.getFloat32(2 + i * 4, true), v)) throw new Error(`${name}: param ${i} differs from the packet`);
    });
    return { alias: manifest.alias, hash, signature: manifest.signatures[0]!, output: manifest.output, params: Array.from(params) };
  });
  return { plugins };
}

/** `plugin-params.json` text: one plugin per block, each param vector on one line. */
export function serializePluginParams(file: { plugins: PluginParamsEntry[] }): string {
  const blocks = file.plugins.map((p) => {
    const { params, ...head } = p;
    const fields = Object.entries(head).map(([k, v]) => `      ${JSON.stringify(k)}: ${JSON.stringify(v)},`);
    return ['    {', ...fields, `      "params": ${JSON.stringify(params)}`, '    }'].join('\n');
  });
  return `{\n  "plugins": [\n${blocks.join(',\n')}\n  ]\n}\n`;
}

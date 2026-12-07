/**
 * Writes the packets of a realistic scale show, built by the app's own
 * builders, for the native engine host's opt-in show test
 * (`src-tauri/src/engine/tests/native_show_e2e.rs`). Nothing here is
 * committed output: the directory is a scratch fixture (~100 MB at 1M).
 *
 * Opt-in (a vitest file only for the app's aliases; skipped without `PM_SHOW_OUT`):
 *   PM_SHOW_OUT=<dir> [PM_SHOW_CHANNELS=1000000] bunx vitest run --config tests/native-show/vitest.config.ts
 *
 * Files (unframed payloads, i.e. `ENGINE_FRAME_HEADER` stripped, as the hosts dispatch them):
 * - `layout.bin` 0x14, `channels.bin` 0x15 (scale scenario `own-playing`: every
 *   channel its own playing chaser), `effects.bin` 0x17 (one colour effect over
 *   every strip with a travel segment and a noise texture), `intensity.bin` 0x18 (one group per 8 strips);
 * - `modifiers.bin` 0x16 + `modifiers.json` (plugin table): waveform (scalar,
 *   RGB of every pixel) + color-adjust (rgb, every pixel);
 * - `plugins.json`: hashes of all built-in plugins (wasm in `public/plugins/`);
 * - edit stream: `chan-delta-<k>.bin` 0x1B (one pixel's channels with a new
 *   value, first / middle / last strip and a few more), `layout-delta-<k>.bin`
 *   0x1C (one strip moved), `factors-<k>.bin` 0x1D (master / group fader levels).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import {
  buildChannelsBin, buildEffectsBin, buildLayoutBin, buildLayoutDeltaBin, buildModifiersBin,
  ENGINE_FRAME_HEADER, TYPE_CHAN_DELTA,
} from '../../app/utils/connectors/binary-encoder';
import { createEffect, createMotionSegment, createTexture } from '../../app/utils/effects/defaults';
import { buildIntensityMap, encodeIntensityFactors } from '../../app/utils/engine/intensity';
import { createModifier } from '../../app/utils/engine/modifiers';
import { buildScaleFixtures } from '../../app/utils/engine/scale-scenario';
import { BUILTIN_BY_ALIAS, BUILTIN_PLUGINS } from '../../app/utils/plugins/builtin-index';
import { getManifest } from '../../app/utils/plugins/plugin-store';

const OUT = process.env.PM_SHOW_OUT;

describe.skipIf(!OUT)('native show fixture', () => {
  it('writes the packets', () => {
    writeShow(OUT!, Number(process.env.PM_SHOW_CHANNELS ?? 1_000_000));
  });
});

/** Builds the show and writes every file into `out`. */
function writeShow(out: string, channels: number): void {
mkdirSync(out, { recursive: true });
/** Strips the engine frame header. */
const body = (p: Uint8Array) => p.subarray(ENGINE_FRAME_HEADER);
const write = (name: string, data: Uint8Array) => writeFileSync(join(out, name), data);
const t0 = performance.now();

// ── Full state ───────────────────────────────────
const fixtures = buildScaleFixtures({ channels, variant: 'own-playing' });
write('layout.bin', body(buildLayoutBin(fixtures)));
write('channels.bin', body(buildChannelsBin(fixtures)));
const effect = createEffect('color', 'motion', fixtures.map(f => f.id), 'show-effect');
effect.motion.items.push(createMotionSegment('travel'));
// A noise texture on the same effect (motion + texture, as a show in the app).
effect.texture.items.push(createTexture('noise'));
write('effects.bin', body(buildEffectsBin([effect], fixtures)));
const groups = Array.from({ length: Math.ceil(fixtures.length / 8) }, (_, g) => ({ key: `g${g}`, fixtureIds: fixtures.slice(g * 8, g * 8 + 8).map(f => f.id) }));
const map = buildIntensityMap(fixtures, groups);
write('intensity.bin', map.payload);
const mods = ['waveform', 'color-adjust'].map(name => {
  const hash = BUILTIN_BY_ALIAS[`@pixelmapper/${name}`]!;
  const scalar = getManifest(hash)?.signatures[0] === 'scalar';
  return createModifier(hash, { id: `show-${name}`, ...(scalar ? { targetChannels: ['RED', 'GREEN', 'BLUE'] } : {}) });
});
const { packet, plugins } = buildModifiersBin(mods, fixtures, getManifest);
write('modifiers.bin', body(packet));
writeFileSync(join(out, 'modifiers.json'), JSON.stringify(plugins));
writeFileSync(join(out, 'plugins.json'), JSON.stringify(BUILTIN_PLUGINS.map(p => p.hash)));

// ── Edit stream ──────────────────────────────────
const picks = [0, fixtures.length >> 1, fixtures.length - 1, 7, 333, fixtures.length - 9];
picks.forEach((idx, k) => {
  const f = fixtures[idx]!;
  // One pixel (3 channels) of strip `idx` gets a static new value, as a colour edit would.
  for (let c = 0; c < 3; c++) {
    const ch = f.channels[(k * 17 + c) % f.channels.length]!;
    ch.chaserConfig = { ...ch.chaserConfig, stepValues: [40 + k * 30 + c], isPlaying: false } as typeof ch.chaserConfig;
  }
  write(`chan-delta-${k}.bin`, body(buildChannelsBin([f], TYPE_CHAN_DELTA)));
  f.fixturePosition = { ...f.fixturePosition, x: (f.fixturePosition?.x ?? 0.5) + 0.01 * (k + 1) };
  write(`layout-delta-${k}.bin`, body(buildLayoutDeltaBin(fixtures, [idx])));
});
for (let k = 0; k < 8; k++) {
  const levels = new Map(groups.slice(0, 4).map((g, i) => [g.key, { fixtureIds: g.fixtureIds, level: ((k + i) % 8) / 8 }]));
  write(`factors-${k}.bin`, encodeIntensityFactors(map.classes, 1 - k / 16, levels));
}
// A second full layout (every strip moved), sent occasionally.
for (const f of fixtures) f.fixturePosition = { ...f.fixturePosition, x: (f.fixturePosition?.x ?? 0.5) - 0.02 };
write('layout-2.bin', body(buildLayoutBin(fixtures)));
console.log(`${channels} channels, ${fixtures.length} strips, plugins in table ${plugins.length}, ${(performance.now() - t0).toFixed(0)} ms → ${out}`);
}

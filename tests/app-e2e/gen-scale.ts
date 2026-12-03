/**
 * Writes a scale project snapshot (JSON) for the stub backend's `/__seed`,
 * built by the app's own generator (`scale-project.ts`).
 * Usage: bun tests/app-e2e/gen-scale.ts <strips|pixels> <channels> <out.json> [own-static|own-playing|shared]
 * strips = RGB strips of 170 heads (one universe each), pixels = one RGB
 * pixel per fixture (1M channels = 333k fixtures, ~450 MB of JSON).
 * The optional variant (strips only) picks the chaser configs of
 * `scale-scenario.ts`; default `own-static` (= `buildScaleProject`).
 */
import { writeFileSync } from 'node:fs';
import { buildScaleProject } from '../../app/utils/engine/scale-project';
import { buildScaleFixtures, type ScaleVariant } from '../../app/utils/engine/scale-scenario';
import { serializeProject } from '../../app/utils/engine/serialize';

const [shape, channels, out] = [process.argv[2] as 'strips' | 'pixels', Number(process.argv[3]), process.argv[4]!];
const variant = (process.argv[5] ?? 'own-static') as ScaleVariant;
const t0 = performance.now();
// Playing / shared chasers exist for strips only; pixels keep the static generator.
const fixtures = shape === 'strips' && variant !== 'own-static' ? buildScaleFixtures({ channels, variant }) : buildScaleProject(shape, channels);
const json = JSON.stringify(serializeProject(fixtures, [], {}, []));
writeFileSync(out, json);
console.log(`${shape} ${variant} ${channels}: ${fixtures.length} fixtures, ${(json.length / 1e6).toFixed(1)} MB, ${(performance.now() - t0).toFixed(0)} ms`);

/**
 * Writes a scale project snapshot (JSON) for the stub backend's `/__seed`,
 * built by the app's own generator (`scale-project.ts`).
 * Usage: bun tests/app-e2e/gen-scale.ts <strips|pixels> <channels> <out.json>
 * strips = RGB strips of 170 heads (one universe each), pixels = one RGB
 * pixel per fixture (1M channels = 333k fixtures, ~450 MB of JSON).
 */
import { writeFileSync } from 'node:fs';
import { buildScaleProject } from '../../app/utils/engine/scale-project';
import { serializeProject } from '../../app/utils/engine/serialize';

const [shape, channels, out] = [process.argv[2] as 'strips' | 'pixels', Number(process.argv[3]), process.argv[4]!];
const t0 = performance.now();
const fixtures = buildScaleProject(shape, channels);
const json = JSON.stringify(serializeProject(fixtures, [], {}, []));
writeFileSync(out, json);
console.log(`${shape} ${channels}: ${fixtures.length} fixtures, ${(json.length / 1e6).toFixed(1)} MB, ${(performance.now() - t0).toFixed(0)} ms`);

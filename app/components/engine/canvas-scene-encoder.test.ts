/**
 * Scene payload of the editor canvas: layout, per-fixture record caching
 * (versions change only for fixtures whose inputs changed) and the round
 * trip through the real `rs-engine-canvas` build (hit tests after a sync).
 */
// @vitest-environment node
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { enginePkgDir } from '~~/scripts/engine-packages';
import { makeBarFixture } from '~/utils/operations/test-utils';
import { CANVAS_SCENE_MAGIC, CanvasSceneEncoder, type CanvasSceneState } from './canvas-scene-encoder';

/** Default view state: top face, nothing selected. */
const state = (over: Partial<CanvasSceneState> = {}): CanvasSceneState => ({
  selectedIds: new Set(), editingId: null, focusedHandle: null, face: 'top', ...over,
});

/** (key, version, length) of every record of a payload. */
function headers(payload: Uint8Array): Array<[number, number, number]> {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  expect(view.getUint32(0, true)).toBe(CANVAS_SCENE_MAGIC);
  const out: Array<[number, number, number]> = [];
  let at = 8;
  for (let i = 0; i < view.getUint32(4, true); i++) {
    const rec: [number, number, number] = [view.getUint32(at, true), view.getUint32(at + 4, true), view.getUint32(at + 8, true)];
    out.push(rec);
    at += 12 + rec[2];
  }
  expect(at).toBe(payload.length);
  return out;
}

describe('CanvasSceneEncoder', () => {
  it('re-encodes only fixtures whose inputs changed', () => {
    const a = makeBarFixture('a', 0.2, 0.5);
    const b = makeBarFixture('b', 0.6, 0.5);
    const enc = new CanvasSceneEncoder();
    const first = headers(enc.encode([a, b], state()));
    expect(headers(enc.encode([a, b], state()))).toEqual(first);
    b.fixturePosition = { x: 0.7, y: 0.5 };
    const moved = headers(enc.encode([a, b], state()));
    expect(moved[0]).toEqual(first[0]);
    expect(moved[1]![0]).toBe(first[1]![0]);
    expect(moved[1]![1]).not.toBe(first[1]![1]);
    // Selection is part of the record.
    const selected = headers(enc.encode([a, b], state({ selectedIds: new Set(['a']) })));
    expect(selected[0]![1]).not.toBe(first[0]![1]);
    expect(selected[1]).toEqual(moved[1]);
  });

  it('never reuses a version across encoders', () => {
    const a = makeBarFixture('a', 0.2, 0.5);
    const v1 = headers(new CanvasSceneEncoder().encode([a], state()))[0]![1];
    const v2 = headers(new CanvasSceneEncoder().encode([a], state()))[0]![1];
    expect(v1).not.toBe(v2);
  });

  const canvasPkg = enginePkgDir('rs-engine-canvas');
  it.skipIf(!existsSync(join(canvasPkg, 'rs_engine_canvas_bg.wasm')))('round-trips through the canvas build', async () => {
    const mod = await import(join(canvasPkg, 'rs_engine_canvas.js'));
    await mod.default({ module_or_path: readFileSync(join(canvasPkg, 'rs_engine_canvas_bg.wasm')) });
    const canvas = new mod.WasmCanvas();
    canvas.set_world(3000, 3000);
    canvas.set_viewport(3000, 3000);
    canvas.set_camera(0, 0, 1);
    const a = makeBarFixture('a', 0.2, 0.5);
    const b = makeBarFixture('b', 0.6, 0.5);
    const enc = new CanvasSceneEncoder();
    canvas.sync_scene(enc.encode([a, b], state()));
    expect(canvas.hit_test(600, 1500)).toBe('a');
    expect(canvas.hit_test(1800, 1500)).toBe('b');
    // Drag b: only its record changes, the scene follows.
    b.fixturePosition = { x: 0.8, y: 0.5 };
    canvas.sync_scene(enc.encode([a, b], state()));
    expect(canvas.hit_test(1800, 1500)).toBeUndefined();
    expect(canvas.hit_test(2400, 1500)).toBe('b');
    // The needed DMX range covers both bars (12 channels from address 1).
    expect(Array.from(canvas.prepare_frame())).toEqual([0, 12]);
    canvas.free();
  });
});

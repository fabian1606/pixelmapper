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

  it('update returns only the changed records while the layout stays', () => {
    const a = makeBarFixture('a', 0.2, 0.5);
    const b = makeBarFixture('b', 0.6, 0.5);
    const enc = new CanvasSceneEncoder();
    expect(enc.update([a, b], state())).toBeNull();
    const before = headers(enc.payload());
    expect(headers(enc.update([a, b], state())!)).toEqual([]);
    b.fixturePosition = { x: 0.7, y: 0.5 };
    const patch = headers(enc.update([a, b], state())!);
    // The complete payload follows the patch.
    const after = headers(enc.payload());
    expect(patch).toEqual([after[1]]);
    expect(after[0]).toEqual(before[0]);
    expect(patch[0]![0]).toBe(before[1]![0]);
    // A layout change (removed fixture) needs the complete payload again.
    expect(enc.update([b], state())).toBeNull();
    // ... and so does every update until it was handed out.
    expect(enc.update([b], state())).toBeNull();
    enc.payload();
    expect(enc.update([b], state())).not.toBeNull();
    // A new consumer: invalidate forces a complete payload.
    enc.invalidate();
    expect(enc.update([b], state())).toBeNull();
  });

  it('a hinted update compares only the hinted fixtures while list and view state are the same', () => {
    const a = makeBarFixture('a', 0.2, 0.5);
    const b = makeBarFixture('b', 0.6, 0.5);
    const list = [a, b];
    const s = state();
    const enc = new CanvasSceneEncoder();
    enc.update(list, s);
    enc.payload();
    b.fixturePosition = { x: 0.7, y: 0.5 };
    a.fixturePosition = { x: 0.1, y: 0.5 };
    // Only b is hinted: a's change waits for the next full comparison.
    expect(headers(enc.update(list, s, [b])!)).toHaveLength(1);
    expect(headers(enc.update(list, s)!)).toHaveLength(1);
    // Another view state object: the hint is not trusted, everything is compared.
    a.fixturePosition = { x: 0.15, y: 0.5 };
    expect(headers(enc.update(list, state(), [b])!)).toHaveLength(1);
    // An unknown hinted fixture falls back to the full comparison.
    const s2 = state();
    enc.update(list, s2);
    a.fixturePosition = { x: 0.3, y: 0.5 };
    expect(headers(enc.update(list, s2, [makeBarFixture('x', 0, 0)])!)).toHaveLength(1);
    // The complete payload holds every hinted change.
    const full = headers(enc.payload());
    expect(full).toHaveLength(2);
  });

  it('a sync costs in proportion to the changed fixtures, not the scene', () => {
    // 20k fixtures: a sync with one moved fixture must stay far below a full encode.
    const fixtures = Array.from({ length: 20_000 }, (_, i) => makeBarFixture(`f${i}`, (i % 200) / 200, Math.floor(i / 200) / 100));
    const enc = new CanvasSceneEncoder();
    let t = performance.now();
    enc.encode(fixtures, state());
    const fullMs = performance.now() - t;
    let best = Infinity;
    for (let r = 0; r < 5; r++) {
      fixtures[7]!.fixturePosition = { x: 0.5 + r / 100, y: 0.5 };
      t = performance.now();
      const patch = enc.update(fixtures, state());
      best = Math.min(best, performance.now() - t);
      expect(headers(patch!).length).toBe(1);
    }
    expect(best).toBeLessThan(Math.max(fullMs / 10, 2));
    // Drag frames with a hint: independent of the scene size.
    const s = state();
    enc.update(fixtures, s);
    let hinted = Infinity;
    for (let r = 0; r < 5; r++) {
      fixtures[7]!.fixturePosition = { x: 0.6 + r / 100, y: 0.5 };
      t = performance.now();
      expect(headers(enc.update(fixtures, s, [fixtures[7]!])!).length).toBe(1);
      hinted = Math.min(hinted, performance.now() - t);
    }
    expect(hinted).toBeLessThan(Math.max(best / 5, 0.5));
  });

  it('updateChanged patches exactly what update would (named changes, new list arrays, scrub of a missed change)', () => {
    const fixtures = Array.from({ length: 2000 }, (_, i) => makeBarFixture(`f${i}`, (i % 50) / 50, Math.floor(i / 50) / 40));
    const plain = new CanvasSceneEncoder();
    const inc = new CanvasSceneEncoder();
    let s = state();
    plain.encode(fixtures, s);
    inc.encode(fixtures, s);
    // Records (key → version-independent bytes) of a patch.
    const records = (p: Uint8Array) => headers(p).map(h => h[0]);
    for (let r = 0; r < 20; r++) {
      const touched = [fixtures[(r * 37) % 2000]!, fixtures[(r * 91) % 2000]!];
      for (const f of touched) f.fixturePosition = { x: f.fixturePosition.x + 0.001, y: f.fixturePosition.y };
      // Every other round: a new array of the same list, and a selection change.
      const list = r % 2 ? fixtures.slice() : fixtures;
      if (r % 3 === 0) s = state({ selectedIds: new Set([`f${r}`]) });
      const changed = new Set(touched);
      // The selection's fixtures (old and new) are named by the caller.
      for (const f of fixtures) if (f.id === `f${r}` || f.id === `f${r - 3}` || f.id === `f${r - 2}` || f.id === `f${r - 1}`) changed.add(f);
      expect(records(inc.updateChanged(list, s, changed)!)).toEqual(records(plain.update(list, s)!));
    }
    // A change nobody named is found by the rotating window within n / 512 updates.
    fixtures[1500]!.fixturePosition = { x: 0.99, y: 0.99 };
    let found = false;
    for (let k = 0; k < 4 && !found; k++) found = headers(inc.updateChanged(fixtures, s, [])!).length > 0;
    expect(found).toBe(true);
    // Complete payloads agree.
    plain.update(fixtures, s);
    expect(headers(inc.payload()).map(h => [h[0], h[2]])).toEqual(headers(plain.payload()).map(h => [h[0], h[2]]));
  });

  it('updateChanged costs the named changes, not the scene (100k fixtures)', () => {
    const fixtures = Array.from({ length: 100_000 }, (_, i) => makeBarFixture(`f${i}`, (i % 400) / 400, Math.floor(i / 400) / 250));
    const enc = new CanvasSceneEncoder();
    const s = state();
    enc.encode(fixtures, s);
    let t = performance.now();
    enc.update(fixtures.slice(), s);
    const fullCompare = performance.now() - t;
    let best = Infinity;
    for (let r = 0; r < 5; r++) {
      const f = fixtures[r * 1000]!;
      f.fixturePosition = { x: 0.5, y: r / 10 };
      const list = fixtures.slice();
      t = performance.now();
      expect(headers(enc.updateChanged(list, s, [f])!).length).toBeGreaterThanOrEqual(1);
      best = Math.min(best, performance.now() - t);
    }
    // A new list array costs a pointer compare; no record is compared beyond the named ones + 512.
    expect(best).toBeLessThan(Math.max(fullCompare / 4, 3));
  }, 60_000);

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
    // A patch (only b's record) moves it like a complete payload.
    b.fixturePosition = { x: 0.2, y: 0.8 };
    const patch = enc.update([a, b], state());
    expect(headers(patch!)).toHaveLength(1);
    canvas.patch_scene(patch);
    expect(canvas.hit_test(2400, 1500)).toBeUndefined();
    expect(canvas.hit_test(600, 2400)).toBe('b');
    expect(canvas.hit_test(600, 1500)).toBe('a');
    canvas.free();
  });
});

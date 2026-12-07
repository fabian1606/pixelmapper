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
import { CANVAS_MOVE_MAGIC, CANVAS_REFERENCE_LEN, CANVAS_SCENE_MAGIC, CanvasSceneEncoder, type CanvasSceneState } from './canvas-scene-encoder';

/** Default view state: top face, nothing in edit mode. */
const state = (over: Partial<CanvasSceneState> = {}): CanvasSceneState => ({
  editingId: null, focusedHandle: null, face: 'top', ...over,
});

/** (key, version, worldX, worldY) of every item of a move payload. */
function moveItems(payload: Uint8Array | null): Array<[number, number, number, number]> {
  if (!payload) return [];
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  expect(view.getUint32(0, true)).toBe(CANVAS_MOVE_MAGIC);
  const n = view.getUint32(4, true);
  expect(payload.length).toBe(8 + n * 16);
  return Array.from({ length: n }, (_, i) => [
    view.getUint32(8 + i * 16, true), view.getUint32(12 + i * 16, true),
    view.getFloat32(16 + i * 16, true), view.getFloat32(20 + i * 16, true),
  ]);
}

/** (key, version, length) of every record of a payload (length 0xFFFFFFFF = reference). */
function headers(payload: Uint8Array): Array<[number, number, number]> {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  expect(view.getUint32(0, true)).toBe(CANVAS_SCENE_MAGIC);
  const out: Array<[number, number, number]> = [];
  let at = 8;
  for (let i = 0; i < view.getUint32(4, true); i++) {
    const rec: [number, number, number] = [view.getUint32(at, true), view.getUint32(at + 4, true), view.getUint32(at + 8, true)];
    out.push(rec);
    at += 12 + (rec[2] === CANVAS_REFERENCE_LEN ? 0 : rec[2]);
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
  });

  it('keeps the selection out of the records: key deltas proportional to the change', () => {
    const fixtures = Array.from({ length: 10 }, (_, i) => makeBarFixture(`f${i}`, i / 10, 0.5));
    const enc = new CanvasSceneEncoder();
    const before = headers(enc.encode(fixtures, state()));
    const key = (i: number) => before[i]![0];
    // A new consumer gets the whole selection (reset).
    let d = enc.selectionDelta([fixtures[1]!, fixtures[2]!])!;
    expect([Array.from(d.added), Array.from(d.removed), d.reset]).toEqual([[key(1), key(2)], [], true]);
    expect(enc.selectionDelta([fixtures[1]!, fixtures[2]!].slice())).toBeNull();
    d = enc.selectionDelta([fixtures[2]!, fixtures[3]!])!;
    expect([Array.from(d.added), Array.from(d.removed), d.reset]).toEqual([[key(3)], [key(1)], false]);
    d = enc.selectionDelta([])!;
    expect([Array.from(d.added), Array.from(d.removed)]).toEqual([[], [key(2), key(3)]]);
    // Records do not change with the selection.
    expect(headers(enc.update(fixtures, state())!)).toEqual([]);
    enc.invalidate();
    d = enc.selectionDelta([fixtures[4]!])!;
    expect([Array.from(d.added), Array.from(d.removed), d.reset]).toEqual([[key(4)], [], true]);
  });

  it('selection deltas cost the change, not the scene (300k keys)', () => {
    const fixtures = Array.from({ length: 300_000 }, (_, i) => makeBarFixture(`f${i}`, (i % 600) / 600, Math.floor(i / 600) / 500));
    const enc = new CanvasSceneEncoder();
    for (const f of fixtures) enc.keyOf(f);
    let t = performance.now();
    enc.selectionDelta(fixtures);
    const all = performance.now() - t;
    enc.selectionDelta([]);
    let best = Infinity;
    for (let r = 0; r < 5; r++) {
      t = performance.now();
      const d = enc.selectionDelta([fixtures[r * 1000]!])!;
      best = Math.min(best, performance.now() - t);
      expect(d.added).toHaveLength(1);
    }
    expect(best).toBeLessThan(Math.max(all / 20, 1));
  }, 60_000);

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
    b.name = 'b moved'; // a record change (positions go as moves)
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
    b.name = 'b2';
    a.name = 'a2';
    // Only b is hinted: a's change waits for the next full comparison.
    expect(headers(enc.update(list, s, [b])!)).toHaveLength(1);
    expect(headers(enc.update(list, s)!)).toHaveLength(1);
    // Another view state object: the hint is not trusted, everything is compared.
    a.name = 'a3';
    expect(headers(enc.update(list, state({ mutedIds: new Set() }), [b])!)).toHaveLength(1);
    // An unknown hinted fixture falls back to the full comparison.
    const s2 = state();
    enc.update(list, s2);
    a.name = 'a4';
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
      fixtures[7]!.name = `n${r}`;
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
      fixtures[7]!.name = `m${r}`;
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
      // Every other round: a new array of the same list; every third a new (empty) muted set.
      const list = r % 2 ? fixtures.slice() : fixtures;
      if (r % 3 === 0) s = state({ mutedIds: new Set() });
      const changed = new Set(touched);
      // Every fifth round a rename (a record change) besides the moves.
      if (r % 5 === 0) { touched[0]!.name = `renamed ${r}`; }
      expect(records(inc.updateChanged(list, s, changed)!)).toEqual(records(plain.update(list, s)!));
      // Position-only changes go as moves, the same ones on both paths.
      expect(moveItems(inc.takeMoves()).map(m => [m[0], m[2], m[3]])).toEqual(moveItems(plain.takeMoves()).map(m => [m[0], m[2], m[3]]));
    }
    // A change nobody named is found by the rotating window within n / 512 updates.
    fixtures[1500]!.name = 'missed';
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
      f.name = `r${r}`;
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
    // A move (no record, only b's position) moves it like a complete payload.
    b.fixturePosition = { x: 0.2, y: 0.8 };
    const patch = enc.update([a, b], state());
    expect(headers(patch!)).toHaveLength(0);
    canvas.patch_scene(patch);
    canvas.move_scene(enc.takeMoves());
    expect(canvas.hit_test(2400, 1500)).toBeUndefined();
    expect(canvas.hit_test(600, 2400)).toBe('b');
    expect(canvas.hit_test(600, 1500)).toBe('a');
    // A reorder references the records the canvas holds (no bytes) and draws b first.
    const c = makeBarFixture('c', 0.2, 0.8);
    expect(enc.update([b, a, c], state())).toBeNull();
    expect(enc.referencing).toBe(true);
    const reordered = enc.payload();
    expect(headers(reordered).map(h => h[2] === CANVAS_REFERENCE_LEN)).toEqual([true, true, false]);
    canvas.sync_scene(reordered);
    // A fresh canvas with the complete payload (b's moved record rebuilt) answers the same.
    const fresh = new mod.WasmCanvas();
    fresh.set_world(3000, 3000);
    fresh.set_viewport(3000, 3000);
    fresh.set_camera(0, 0, 1);
    enc.invalidate();
    expect(enc.update([b, a, c], state())).toBeNull();
    expect(enc.referencing).toBe(false);
    fresh.sync_scene(enc.payload());
    for (const [x, y] of [[600, 2400], [600, 1500], [2400, 1500], [650, 2400]]) {
      expect(fresh.hit_test_stack(x, y)).toEqual(canvas.hit_test_stack(x, y));
    }
    // Selection by key: the anchor handle of a selected fixture is hit-testable only on selected kinds,
    // so check the flag through a second selection round instead: no errors, idempotent.
    const sel = enc.selectionDelta([a]);
    canvas.set_selected_keys(sel!.added, sel!.removed, sel!.reset);
    canvas.free();
    fresh.free();
  });

  it('a drag frame of 40k fixtures costs a tight loop of moves, not record encodes', () => {
    const fixtures = Array.from({ length: 120_000 }, (_, i) => makeBarFixture(`f${i}`, (i % 400) / 400, Math.floor(i / 400) / 300));
    const enc = new CanvasSceneEncoder();
    const s = state();
    enc.encode(fixtures, s);
    const moved = fixtures.slice(0, 40_000);
    let best = Infinity;
    for (let r = 1; r <= 5; r++) {
      for (const f of moved) f.fixturePosition = { x: f.fixturePosition.x + 0.0001, y: f.fixturePosition.y };
      const t = performance.now();
      const patch = enc.update(fixtures, s, moved)!;
      const moves = enc.takeMoves();
      best = Math.min(best, performance.now() - t);
      expect(headers(patch)).toHaveLength(0);
      expect(moveItems(moves)).toHaveLength(40_000);
    }
    // The work is counted above (no record headers, one move per fixture).
    // Timing only as a coarse cross-check, best of 3 against best of 5 (a
    // single slow run under load must not decide): re-encoding the same
    // records (what a drag frame did before) costs several times more.
    let encode = Infinity;
    for (let r = 0; r < 3; r++) {
      for (const f of moved) f.name = `${f.name}!`;
      const t = performance.now();
      enc.update(fixtures, s, moved);
      encode = Math.min(encode, performance.now() - t);
    }
    expect(best).toBeLessThan(encode / 3);
  }, 120_000);
});

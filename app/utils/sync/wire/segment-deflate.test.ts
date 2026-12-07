/**
 * Scene segments compress in a worker (`segment-deflate.ts`): the compact
 * body is byte-identical to the inline encode, the main thread posts the
 * texts instead of deflating them (at most 4 in flight), and a failing
 * worker falls back to inline compression with the same result.
 */
// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { makeFragment } from '~/utils/sync/snapshot-doc/fixture-fragment';
import { clearSceneSegmentCache, encodeSceneSegments } from './scene-segments';
import { handleDeflateRequest, type DeflateRequest, type DeflateResponse } from './segment-deflate-core';
import { deflatesInWorker, resetSegmentDeflate } from './segment-deflate';

/** Fragments of `n` pixel-like fixtures (~400 chars each, distinct values). */
function nodes(n: number) {
  return Array.from({ length: n }, (_, i) => makeFragment(`px-${i}`, `{"_type":"fixture","id":"px-${i}","name":"Pixel ${i}","startAddress":${i * 3 + 1},"channels":[${[0, 1, 2].map(o => `{"addressOffset":${o},"chaserConfig":{"stepValues":[${(i * 7 + o) % 256}],"stepsCount":1}}`).join(',')}],"fixturePosition":{"x":${(i % 577) / 577},"y":${Math.floor(i / 577) / 577}}}`));
}

/** Fake worker: answers asynchronously with the real handler; records what it got. */
class FakeWorker {
  static posted = 0;
  static outstanding = 0;
  static maxOutstanding = 0;
  static fail = false;
  onmessage: ((e: MessageEvent<DeflateResponse>) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  postMessage(req: DeflateRequest) {
    FakeWorker.posted++;
    FakeWorker.outstanding++;
    FakeWorker.maxOutstanding = Math.max(FakeWorker.maxOutstanding, FakeWorker.outstanding);
    setTimeout(() => {
      FakeWorker.outstanding--;
      if (FakeWorker.fail) this.onerror?.(new Error('boom'));
      else this.onmessage?.({ data: handleDeflateRequest(req) } as MessageEvent<DeflateResponse>);
    }, 1);
  }
  terminate() {}
}

const g = globalThis as { Worker?: unknown };
const realWorker = g.Worker;

afterEach(() => {
  g.Worker = realWorker;
  resetSegmentDeflate();
  clearSceneSegmentCache();
});

describe('scene segment deflate worker', () => {
  it('produces the inline bytes while the main thread only posts texts (≤ 4 in flight)', async () => {
    const doc = nodes(8000);
    g.Worker = undefined;
    resetSegmentDeflate();
    clearSceneSegmentCache();
    const inline = await encodeSceneSegments(doc);
    expect(inline.length).toBeGreaterThan(4);

    g.Worker = FakeWorker;
    Object.assign(FakeWorker, { posted: 0, outstanding: 0, maxOutstanding: 0, fail: false });
    resetSegmentDeflate();
    clearSceneSegmentCache();
    expect(deflatesInWorker()).toBe(true);
    const viaWorker = await encodeSceneSegments(doc);
    expect(viaWorker).toEqual(inline);
    // Every segment went to the worker, never more than 4 at once.
    expect(FakeWorker.posted).toBe(inline.length);
    expect(FakeWorker.maxOutstanding).toBeLessThanOrEqual(4);
    // A second encode of the same scene reuses every segment (nothing posted).
    FakeWorker.posted = 0;
    expect(await encodeSceneSegments(doc)).toEqual(inline);
    expect(FakeWorker.posted).toBe(0);
  }, 60_000);

  it('falls back to inline compression when the worker fails', async () => {
    const doc = nodes(3000);
    g.Worker = undefined;
    resetSegmentDeflate();
    const inline = await encodeSceneSegments(doc);
    g.Worker = FakeWorker;
    Object.assign(FakeWorker, { posted: 0, outstanding: 0, maxOutstanding: 0, fail: true });
    resetSegmentDeflate();
    clearSceneSegmentCache();
    expect(await encodeSceneSegments(doc)).toEqual(inline);
    // After the failure no new worker is created.
    expect(deflatesInWorker()).toBe(false);
  }, 60_000);
});

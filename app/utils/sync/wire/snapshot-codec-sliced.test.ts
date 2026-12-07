/**
 * The compact snapshot body is the same text as a plain `JSON.stringify`
 * of `{ ...fields, snapshot: { ...head, '~pmz': segments } }`, and encoding
 * a large scene for the first time (every segment new) yields to the event
 * loop: no synchronous span grows with the scene.
 */
// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { makeFragment } from '~/utils/sync/snapshot-doc/fixture-fragment';
import type { SnapshotDoc } from '~/utils/sync/snapshot-doc/snapshot-doc';
import { clearSceneSegmentCache, encodeSceneSegments } from './scene-segments';
import { COMPACT_SCENE_KEY, snapshotWireBody } from './snapshot-codec';

/** A doc of `n` pixel-like fragments (~1.3 KB of JSON each, distinct values). */
function pixelDoc(n: number): SnapshotDoc {
  const nodes = Array.from({ length: n }, (_, i) => {
    const ch = (t: string, o: number) => `{"addressOffset":${o},"beamId":"px","chaserConfig":{"activeEditStep":0,"fadeDuration":{"beatOffset":0,"beatValue":0,"mode":"beat","timeMs":1000},"isPlaying":false,"stepDuration":{"beatOffset":0,"beatValue":0.5,"mode":"beat","timeMs":1000},"stepValues":[${(i * 7 + o) % 256}],"stepsCount":1},"colorValue":"#FFFFFF","defaultValue":0,"role":"COLOR","type":"${t}"}`;
    const json = `{"_type":"fixture","beams":[{"id":"px","localX":0,"localY":0,"localZ":0}],"channels":[${ch('RED', 0)},${ch('GREEN', 1)},${ch('BLUE', 2)}],"fixturePosition":{"x":${(i % 577) / 577},"y":${Math.floor(i / 577) / 577}},"fixtureSize":{"x":1,"y":1},"fixtureType":"","id":"px-${i}","manufacturer":"","name":"Pixel ${i}","positionZ":0,"rollZ":0,"rotation":0,"startAddress":${i * 3 + 1},"tiltX":0}`;
    return makeFragment(`px-${i}`, json);
  });
  return { head: { schemaVersion: 3, presets: [], effects: [] } as never, nodes };
}

describe('compact snapshot body', () => {
  it('is the plain stringify of head + segments, byte count included', async () => {
    clearSceneSegmentCache();
    const doc = pixelDoc(3000);
    const fields = { projectId: 'p', sequenceNumber: 4 };
    const body = await snapshotWireBody(fields, doc, { plainMaxBytes: 1000 });
    clearSceneSegmentCache();
    const segments = await encodeSceneSegments(doc.nodes);
    const reference = JSON.stringify({ ...fields, snapshot: { ...doc.head, [COMPACT_SCENE_KEY]: segments } });
    expect(body.compact).toBe(true);
    expect(body.json).toBe(reference);
    expect(body.bytes).toBe(new TextEncoder().encode(reference).length);
    const empty = await snapshotWireBody({}, doc, { plainMaxBytes: 1000 });
    expect(empty.json).toBe(JSON.stringify({ snapshot: { ...doc.head, [COMPACT_SCENE_KEY]: segments } }));
  }, 60_000);

  it('a first encode of a large scene yields: no synchronous span grows with the scene', async () => {
    clearSceneSegmentCache();
    const doc = pixelDoc(40_000);
    // Gaps of a 1 ms timer while encoding = synchronous spans.
    let last = performance.now();
    let maxGap = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      maxGap = Math.max(maxGap, now - last);
      last = now;
    }, 1);
    const t0 = performance.now();
    await snapshotWireBody({}, doc, { plainMaxBytes: 1000 });
    const total = performance.now() - t0;
    clearInterval(timer);
    // ~50 segments of ≤ 1 MB: one deflate per task (tens of ms), never the whole scene.
    expect(maxGap).toBeLessThan(Math.max(250, total / 6));
  }, 120_000);
});

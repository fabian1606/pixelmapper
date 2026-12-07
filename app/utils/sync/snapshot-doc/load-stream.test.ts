/**
 * Streaming `load-project` body reader: same fields and the same doc as
 * `JSON.parse` + `docFromSnapshot`, for any chunking; malformed bodies throw.
 */
// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { serializeProject } from '~/utils/engine/serialize';
import { buildScaleProject } from '~/utils/engine/scale-project';
import { docFromSnapshot } from './snapshot-doc';
import { LoadBodyReader, readLoadBody } from './load-stream';

/** Reference: whole-body parse. */
function reference(text: string) {
  const { snapshot, ...fields } = JSON.parse(text) as Record<string, unknown>;
  const doc = snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot) ? docFromSnapshot(snapshot as never) : null;
  return { fields, doc };
}

/** A small project with groups, links, odd strings and numbers. */
function sampleBody(): string {
  const fixtures = buildScaleProject('strips', 3 * 512);
  fixtures[0]!.name = 'Quote " backslash \\ unicode ✓   tab\t{[,]}';
  const snapshot = serializeProject(fixtures, [], {}, []) as unknown as Record<string, unknown>;
  const nodes = snapshot.sceneNodes as unknown[];
  // A group holding two fixtures, with links.
  snapshot.sceneNodes = [{ _type: 'group', id: 'g1', name: 'G "1"', expanded: true, children: nodes.slice(0, 2), links: [nodes[2] && (nodes[2] as { id: string }).id] }, ...nodes.slice(2)];
  const tail = [{ sequenceNumber: 3, changeId: 'c1', commandType: 'Move', payload: { a: [1, -2.5e-3, true, false, null, 'x]'] }, userId: 'u', createdAt: '2026' }];
  return ` { "snapshotSequence" : 2,"latestSequence":3 , "tail": ${JSON.stringify(tail)}, "snapshot": ${JSON.stringify(snapshot)}, "extra": -12.5e2 } `;
}

describe('LoadBodyReader', () => {
  it('reads the same fields and doc as a whole-body parse, for any chunking', () => {
    const text = sampleBody();
    const want = reference(text);
    // Small chunks on a small body (a node larger than a chunk is re-joined per chunk).
    const small = '{"snapshotSequence":1,"tail":[{"a":"]\\"}"}],"snapshot":{"schemaVersion":3,"sceneNodes":[{"_type":"fixture","id":1,"name":"x\\"y"},{"_type":"group","id":"g","name":"g","expanded":false,"children":[]}],"bpm":120.5}}';
    for (const size of [1, 2, 3, 5]) {
      const got = readLoadBody(small, size);
      expect(got.fields).toEqual(reference(small).fields);
      expect(got.doc).toEqual(reference(small).doc);
    }
    for (const size of [64, 1000, 1 << 16, text.length]) {
      const got = readLoadBody(text, size);
      expect(got.fields).toEqual(want.fields);
      expect(got.doc).toEqual(want.doc);
    }
  });

  it('snapshot null, absent or not an object → no doc', () => {
    for (const body of ['{"snapshotSequence":0,"tail":[],"snapshot":null}', '{"tail":[]}', '{"snapshot":[1,2],"tail":[]}', '{"snapshot":"x"}']) {
      expect(readLoadBody(body, 3).doc).toBeNull();
      expect(readLoadBody(body, 3).fields).toEqual(reference(body).fields);
    }
    expect(readLoadBody('{"snapshot":{"schemaVersion":3}}').doc).toEqual({ head: { schemaVersion: 3 }, nodes: [] });
  });

  it('throws on malformed or truncated bodies', () => {
    for (const body of ['{"tail":[1,2}', '{"snapshot":{"sceneNodes":[{"id":1,}]}}', '{"a":1', '[1,2]', '{"a":1} x', '{"a" 1}']) {
      expect(() => readLoadBody(body, 2)).toThrow();
    }
  });

  it('keeps only the node being read (no growing buffer over a large body)', () => {
    const snapshot = serializeProject(buildScaleProject('pixels', 30_000), [], {}, []);
    const text = JSON.stringify({ snapshotSequence: 0, latestSequence: 0, tail: [], snapshot });
    const reader = new LoadBodyReader();
    let maxBuffered = 0;
    for (let i = 0; i < text.length; i += 1 << 14) {
      reader.push(text.slice(i, i + (1 << 14)));
      maxBuffered = Math.max(maxBuffered, (reader as unknown as { text: string }).text.length);
    }
    const got = reader.finish();
    expect(got.doc!.nodes).toHaveLength(10_000);
    expect(got.doc).toEqual(docFromSnapshot(snapshot));
    // One chunk plus at most one node.
    expect(maxBuffered).toBeLessThan((1 << 14) + 4096);
  });
});

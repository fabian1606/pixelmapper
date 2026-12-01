import { describe, expect, it } from 'vitest';
import { seededRandom } from '~/utils/engine/perf-test-helpers';
import { DocChunker } from './doc-chunks';
import { makeFragment, type FixtureFragment } from './fixture-fragment';
import type { DocNode, SnapshotDoc } from './snapshot-doc';

/**
 * `DocChunker.encode` reuses remembered chunks whose fragments are the same
 * from a chunk start: the result must equal a fresh chunker's encode of the
 * same doc (same chunk keys, same manifest) after random edits, inserts
 * and removals; and an edit of one fragment costs a pointer compare per
 * fragment, not a pass over the fragment texts.
 */

/** Fragment of fixture `i`, version `v`. */
function frag(i: number, v: number, size = 300): FixtureFragment {
  return makeFragment(i, JSON.stringify({ id: i, v, pad: 'x'.repeat(size + (i * 7919 + v) % 200) }));
}

/** Doc of a fragment list (one group in the middle). */
function docOf(fragments: readonly FixtureFragment[]): SnapshotDoc {
  const mid = Math.floor(fragments.length / 2);
  const nodes: DocNode[] = [
    ...fragments.slice(0, mid),
    { kind: 'group', id: 'g', name: 'G', expanded: true, children: fragments.slice(mid, mid + 50) },
    ...fragments.slice(mid + 50),
  ];
  return { head: {} as SnapshotDoc['head'], nodes };
}

describe('DocChunker incremental encode', () => {
  it('equals a fresh encode after random edits, inserts and removals', () => {
    const rnd = seededRandom(5);
    let fragments = Array.from({ length: 3000 }, (_, i) => frag(i, 0));
    const chunker = new DocChunker();
    chunker.encode(docOf(fragments));
    for (let step = 0; step < 60; step++) {
      const r = rnd();
      const i = Math.floor(rnd() * fragments.length);
      fragments = fragments.slice();
      if (r < 0.6) fragments[i] = frag(fragments[i]!.id as number, step + 1);
      else if (r < 0.8) fragments.splice(i, 0, frag(100_000 + step, 0));
      else fragments.splice(i, 1);
      const doc = docOf(fragments);
      const got = chunker.encode(doc);
      const want = new DocChunker().encode(doc);
      expect(got.manifest).toEqual(want.manifest);
      expect(got.chunks.map(c => c.key)).toEqual(want.chunks.map(c => c.key));
    }
  });

  it('an edit costs pointer compares, not the fragment texts (300k fragments)', () => {
    const fragments = Array.from({ length: 300_000 }, (_, i) => frag(i, 0, 50));
    const chunker = new DocChunker();
    let t = performance.now();
    chunker.encode(docOf(fragments));
    const cold = performance.now() - t;
    let best = Infinity;
    let list = fragments;
    for (let r = 1; r <= 5; r++) {
      list = list.slice();
      list[r * 40_000] = frag(r * 40_000, r, 50);
      const doc = docOf(list);
      t = performance.now();
      const { chunks } = chunker.encode(doc);
      best = Math.min(best, performance.now() - t);
      expect(chunks.length).toBeGreaterThan(10);
    }
    expect(best).toBeLessThan(Math.max(cold / 3, 15));
  }, 120_000);
});

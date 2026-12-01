import { hash128 } from './fragment-hash';
import { makeFragment, type FixtureFragment } from './fixture-fragment';
import type { DocNode, SnapshotDoc, SnapshotHead } from './snapshot-doc';

/**
 * Storage layout of a `SnapshotDoc` in IndexedDB: a small manifest (head,
 * tree skeleton, chunk keys) plus content-addressed chunks of fixture
 * fragments.
 *
 * Chunk boundaries are content-defined (a fragment whose hash has its low
 * bits zero ends a chunk once it is big enough), so an edit changes the one
 * chunk that holds the edited fixture and inserting / removing fixtures
 * shifts boundaries only locally. Writing a doc stores only chunks the
 * project does not have yet: a single-pixel edit writes one chunk of
 * ≤ ~1 MB instead of the whole project. Base and working snapshot share
 * their chunks.
 */

// ── Types ────────────────────────────────────────────────────────────────────

/** Tree skeleton: a number = that many consecutive fixtures (next fragments in order). */
export type SkeletonNode = number | SkeletonGroup;

export interface SkeletonGroup {
  id: string | number;
  name: string;
  expanded: boolean;
  links?: (string | number)[];
  children: SkeletonNode[];
}

/** Everything of a doc but the fragments. */
export interface DocManifest {
  head: SnapshotHead;
  tree: SkeletonNode[];
  /** Chunk keys in fragment order. */
  chunks: string[];
}

/** One stored chunk of consecutive fragments. */
export interface DocChunk {
  key: string;
  /** Fragment ids, in order. */
  ids: (string | number)[];
  /** Fragment hashes, 32 hex chars each, concatenated. */
  hashes: string;
  /** Fragment JSON texts joined with `\n` (JSON text never contains a raw newline). */
  text: string;
}

// ── Chunking parameters ──────────────────────────────────────────────────────

/** A chunk may end at a content-defined boundary once it has this many chars. */
const MIN_CHUNK_CHARS = 64 * 1024;
/** A chunk always ends at this size (chars). */
const MAX_CHUNK_CHARS = 1024 * 1024;
/** And after this many fragments. */
const MAX_CHUNK_FRAGMENTS = 4096;
/** Boundary when the fragment hash's last hex digits are 0 (1 in 16·16). */
const BOUNDARY_MASK = 0x3f;

// ── Encoder (keeps chunks between writes) ────────────────────────────────────

/** A chunk built before, keyed by its first fragment. */
interface MemoChunk {
  fragments: readonly FixtureFragment[];
  chunk: DocChunk;
}

/**
 * Splits docs into manifest + chunks. Keeps the chunks of the previous
 * encode (by fragment identity), so re-encoding an edited doc builds only
 * the chunks whose fragments changed.
 */
export class DocChunker {
  private memo = new Map<FixtureFragment, MemoChunk>();

  /** Remember the chunks of a doc read from storage (their fragments are shared with it). */
  remember(fragments: readonly FixtureFragment[], chunks: readonly DocChunk[]): void {
    let at = 0;
    const next = new Map<FixtureFragment, MemoChunk>();
    for (const chunk of chunks) {
      const n = chunk.ids.length;
      const list = fragments.slice(at, at + n);
      at += n;
      if (list.length > 0) next.set(list[0]!, { fragments: list, chunk });
    }
    this.memo = next;
  }

  /** Manifest and chunks of `doc` (chunks in order; reused ones are the same objects). */
  encode(doc: SnapshotDoc): { manifest: DocManifest; chunks: DocChunk[] } {
    const fragments: FixtureFragment[] = [];
    const tree = skeletonOf(doc.nodes, fragments);
    const chunks: DocChunk[] = [];
    const next = new Map<FixtureFragment, MemoChunk>();
    let start = 0;
    let chars = 0;
    for (let i = 0; i < fragments.length; i++) {
      const f = fragments[i]!;
      chars += f.json.length + 1;
      const count = i - start + 1;
      const last = i === fragments.length - 1;
      const boundary = last
        || chars >= MAX_CHUNK_CHARS
        || count >= MAX_CHUNK_FRAGMENTS
        || (chars >= MIN_CHUNK_CHARS && (parseInt(f.hash.slice(-2), 16) & BOUNDARY_MASK) === 0);
      if (!boundary) continue;
      const list = fragments.slice(start, i + 1);
      const chunk = this.reuse(list) ?? buildChunk(list);
      chunks.push(chunk);
      next.set(list[0]!, { fragments: list, chunk });
      start = i + 1;
      chars = 0;
    }
    this.memo = next;
    return { manifest: { head: doc.head, tree, chunks: chunks.map(c => c.key) }, chunks };
  }

  /** The memoized chunk of exactly these fragments, if any. */
  private reuse(list: readonly FixtureFragment[]): DocChunk | null {
    const hit = this.memo.get(list[0]!);
    if (!hit || hit.fragments.length !== list.length) return null;
    for (let i = 1; i < list.length; i++) if (hit.fragments[i] !== list[i]) return null;
    return hit.chunk;
  }
}

/** A new chunk of `list` (key = hash of the fragment hashes). */
function buildChunk(list: readonly FixtureFragment[]): DocChunk {
  let hashes = '';
  for (const f of list) hashes += f.hash;
  return {
    key: `${hash128(hashes)}-${list.length}`,
    ids: list.map(f => f.id),
    hashes,
    text: list.map(f => f.json).join('\n'),
  };
}

/** Skeleton of doc nodes; fragments are appended to `out` in order. */
function skeletonOf(nodes: readonly DocNode[], out: FixtureFragment[]): SkeletonNode[] {
  const tree: SkeletonNode[] = [];
  for (const node of nodes) {
    if (node.kind === 'group') {
      tree.push({
        id: node.id,
        name: node.name,
        expanded: node.expanded,
        ...(node.links !== undefined ? { links: [...node.links] } : {}),
        children: skeletonOf(node.children, out),
      });
      continue;
    }
    out.push(node);
    const lastIndex = tree.length - 1;
    if (lastIndex >= 0 && typeof tree[lastIndex] === 'number') tree[lastIndex] = (tree[lastIndex] as number) + 1;
    else tree.push(1);
  }
  return tree;
}

// ── Decoder ──────────────────────────────────────────────────────────────────

/** Fragments of stored chunks, in order. Throws when a chunk is inconsistent. */
export function fragmentsOfChunks(chunks: readonly DocChunk[]): FixtureFragment[] {
  const out: FixtureFragment[] = [];
  for (const chunk of chunks) {
    const texts = chunk.text.split('\n');
    if (texts.length !== chunk.ids.length || chunk.hashes.length !== chunk.ids.length * 32) {
      throw new Error(`[snapshot] chunk ${chunk.key} is inconsistent`);
    }
    for (let i = 0; i < texts.length; i++) {
      out.push(makeFragment(chunk.ids[i]!, texts[i]!, chunk.hashes.slice(i * 32, i * 32 + 32)));
    }
  }
  return out;
}

/** Doc of a manifest and its fragments (in order). */
export function docOfManifest(manifest: DocManifest, fragments: readonly FixtureFragment[]): SnapshotDoc {
  let at = 0;
  const build = (tree: readonly SkeletonNode[]): DocNode[] => {
    const nodes: DocNode[] = [];
    for (const entry of tree) {
      if (typeof entry === 'number') {
        for (let k = 0; k < entry; k++) {
          const f = fragments[at++];
          if (!f) throw new Error('[snapshot] manifest refers to missing fragments');
          nodes.push(f);
        }
        continue;
      }
      nodes.push({
        kind: 'group',
        id: entry.id,
        name: entry.name,
        expanded: entry.expanded,
        ...(entry.links !== undefined ? { links: entry.links } : {}),
        children: build(entry.children),
      });
    }
    return nodes;
  };
  const nodes = build(manifest.tree);
  if (at !== fragments.length) throw new Error('[snapshot] manifest and chunks disagree');
  return { head: manifest.head, nodes };
}

import { hash128 } from './fragment-hash';
import { SLICE_MS, yieldTask } from './yield-task';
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

// ── Encoder (keeps chunks between writes) ────────────────────────────────────

/** A chunk built before, keyed by its first fragment. */
interface MemoChunk {
  fragments: readonly FixtureFragment[];
  chunk: DocChunk;
  /**
   * The chunk ended at a boundary its own fragments decide (size, count or
   * a cut fragment), not only because the doc ended there: the same
   * fragments from the same start end the chunk at the same place again.
   */
  natural: boolean;
}

/**
 * Splits docs into manifest + chunks. Keeps the chunks of the previous
 * encode (by fragment identity), so re-encoding an edited doc builds only
 * the chunks whose fragments changed.
 */
export class DocChunker {
  private memo = new Map<FixtureFragment, MemoChunk>();
  /** Scene of the last encode and its tree / chunks (docs are immutable: same nodes = same result). */
  private last: { nodes: readonly DocNode[]; tree: SkeletonNode[]; chunks: DocChunk[] } | null = null;
  /** Chunks built from fragment texts so far (tests, diagnostics). */
  readonly stats = { built: 0 };

  /**
   * Remember the chunks of a doc read from storage (their fragments are
   * shared with it). Adds to what is remembered: the base and the working
   * snapshot are read at open and either may become the live doc.
   */
  remember(fragments: readonly FixtureFragment[], chunks: readonly DocChunk[]): void {
    let at = 0;
    const next = this.memo;
    chunks.forEach((chunk, k) => {
      const n = chunk.ids.length;
      const list = fragments.slice(at, at + n);
      at += n;
      // Every chunk but the last one ended at a boundary of its own.
      if (list.length > 0) next.set(list[0]!, { fragments: list, chunk: lazyChunk(chunk, list), natural: k < chunks.length - 1 });
    });
    this.last = null;
  }

  /** Manifest and chunks of `doc` (chunks in order; reused ones are the same objects). */
  encode(doc: SnapshotDoc): { manifest: DocManifest; chunks: DocChunk[] } {
    const steps = this.encodeSteps(doc);
    for (;;) {
      const step = steps.next();
      if (step.done) return step.value;
    }
  }

  /**
   * `encode` in slices: yields to the event loop whenever building new
   * chunks (joining fragment texts) took longer than `sliceMs`. A doc whose
   * chunks are all new (the first save of a project opened from the server:
   * 1M channels = hundreds of MB of text) never blocks in one piece.
   */
  async encodeSliced(doc: SnapshotDoc, sliceMs = SLICE_MS): Promise<{ manifest: DocManifest; chunks: DocChunk[] }> {
    const steps = this.encodeSteps(doc);
    let start = performance.now();
    for (;;) {
      const step = steps.next();
      if (step.done) return step.value;
      if (performance.now() - start > sliceMs) {
        await yieldTask();
        start = performance.now();
      }
    }
  }

  /**
   * The encode, as steps: yields after every chunk it had to build. Runs
   * against the memo as it is when each step resumes; overlapping runs stay
   * correct (the memo only decides what is reused), the last one to finish
   * leaves its memo.
   */
  private *encodeSteps(doc: SnapshotDoc): Generator<void, { manifest: DocManifest; chunks: DocChunk[] }> {
    const last = this.last;
    if (last && last.nodes === doc.nodes) {
      return { manifest: { head: doc.head, tree: last.tree, chunks: last.chunks.map(c => c.key) }, chunks: last.chunks };
    }
    const fragments: FixtureFragment[] = [];
    const tree = skeletonOf(doc.nodes, fragments);
    const chunks: DocChunk[] = [];
    /** `chunks` in their remembered form (no text). */
    const remembered: DocChunk[] = [];
    const next = new Map<FixtureFragment, MemoChunk>();
    let start = 0;
    let chars = 0;
    for (let i = 0; i < fragments.length; i++) {
      if (i === start) {
        // A chunk start: the same fragments as a remembered chunk that ended
        // at its own boundary give the same chunk (no per-fragment work).
        const hit = this.memo.get(fragments[i]!);
        if (hit?.natural && this.sameRun(hit.fragments, fragments, i)) {
          chunks.push(hit.chunk);
          remembered.push(hit.chunk);
          next.set(fragments[i]!, hit);
          i += hit.fragments.length - 1;
          start = i + 1;
          continue;
        }
      }
      const f = fragments[i]!;
      chars += f.json.length + 1;
      const count = i - start + 1;
      const natural = chars >= MAX_CHUNK_CHARS
        || count >= MAX_CHUNK_FRAGMENTS
        || (chars >= MIN_CHUNK_CHARS && f.cut);
      if (!natural && i !== fragments.length - 1) continue;
      const list = fragments.slice(start, i + 1);
      const reused = this.reuse(list);
      if (!reused) this.stats.built++;
      const chunk = reused ?? buildChunk(list);
      const memo = reused ?? lazyChunk(chunk, list);
      chunks.push(chunk);
      remembered.push(memo);
      next.set(list[0]!, { fragments: list, chunk: memo, natural });
      start = i + 1;
      chars = 0;
      if (!reused) yield;
    }
    this.memo = next;
    // Remembered chunks never hold their text (see `lazyChunk`).
    this.last = { nodes: doc.nodes, tree, chunks: remembered };
    return { manifest: { head: doc.head, tree, chunks: chunks.map(c => c.key) }, chunks };
  }

  /** True when `fragments` from `at` start with exactly the fragments of `run`. */
  private sameRun(run: readonly FixtureFragment[], fragments: readonly FixtureFragment[], at: number): boolean {
    if (at + run.length > fragments.length) return false;
    for (let k = 1; k < run.length; k++) if (run[k] !== fragments[at + k]) return false;
    return true;
  }

  /** The memoized chunk of exactly these fragments, if any. */
  private reuse(list: readonly FixtureFragment[]): DocChunk | null {
    const hit = this.memo.get(list[0]!);
    if (!hit || hit.fragments.length !== list.length) return null;
    for (let i = 1; i < list.length; i++) if (hit.fragments[i] !== list[i]) return null;
    return hit.chunk;
  }
}

/**
 * The remembered form of a chunk: key, ids and hashes as stored, the text
 * rebuilt from its fragments when read (the spread of a chunk record into
 * an IndexedDB write reads it). A chunk the project already stores is never
 * written again, so remembered chunks cost no second copy of every
 * fragment text (the fragments hold it).
 */
function lazyChunk(chunk: DocChunk, fragments: readonly FixtureFragment[]): DocChunk {
  const out = { key: chunk.key, ids: chunk.ids, hashes: chunk.hashes } as DocChunk;
  Object.defineProperty(out, 'text', { enumerable: true, get: () => fragments.map(f => f.json).join('\n') });
  return out;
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

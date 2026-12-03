import { inflateSync } from 'fflate';
import type { DocNode } from '~/utils/sync/snapshot-doc/snapshot-doc';
import { yieldTask } from '~/utils/sync/snapshot-doc/yield-task';
import { base64ToBytes } from './base64';
import { deflateSegment, deflatesInWorker } from './segment-deflate';

/**
 * The scene of a compact server snapshot (`snapshot-codec.ts`): the
 * `sceneNodes` JSON text cut into segments, each compressed on its own
 * (raw deflate, base64). Decoding inflates the segments in order; their
 * concatenation is the `sceneNodes` array text.
 *
 * Segments end at content-defined fixture boundaries, and each compressed
 * segment is cached by the fragment hashes it holds: the next save of the
 * same project recompresses only segments with a changed fixture (a
 * single-pixel edit: one segment of ≤ 1 MB).
 *
 * Encoding never blocks the main thread for long: the scene is walked
 * lazily (no array of all parts) and yields every `SLICE_MS`; new segments
 * are compressed in a worker (`segment-deflate.ts`, at most
 * `MAX_IN_FLIGHT` at once), so the first save of a session — every segment
 * new — costs the main thread only the walk. Without a worker each segment
 * is compressed inline in its own task (one `deflateSync` of ≤ 1 MB).
 */

// ── Constants ────────────────────────────────────────────────────────────────

/** A segment closes at the next boundary fixture once it holds this many characters. */
const MIN_SEGMENT_CHARS = 128 * 1024;

/** A segment closes after the part that makes it this long, boundary or not. */
const MAX_SEGMENT_CHARS = 1024 * 1024;

/** Segments compressing at once (bounds the texts queued for the worker). */
const MAX_IN_FLIGHT = 4;

/** Compression time per slice before yielding to the event loop (ms). */
const SLICE_MS = 8;

// ── Parts ────────────────────────────────────────────────────────────────────

/** A piece of the scene text and its cache key (fragment hash, or the text itself). */
interface ScenePart {
  text: string;
  key: string;
  /** Fixture whose hash makes it a content-defined boundary. */
  cut: boolean;
}

/** True for a fragment hash that may end a segment (1 in 256). */
function isCut(hash: string): boolean {
  return hash.endsWith('00');
}

/** The part of a fixture fragment (`part` is reused: the consumer reads it before the next one). */
function fixturePart(node: DocNode & { kind: 'fixture' }, part: ScenePart): ScenePart {
  part.text = node.json;
  part.key = `F${node.hash}`;
  part.cut = isCut(node.hash);
  return part;
}

/** A structural part (brackets, commas, group heads). */
function plainPart(text: string, part: ScenePart): ScenePart {
  part.text = text;
  part.key = text;
  part.cut = false;
  return part;
}

/** Parts of a doc node (groups as their JSON around the children), in text order. */
function* nodeParts(node: DocNode, part: ScenePart): Generator<ScenePart> {
  if (node.kind !== 'group') {
    yield fixturePart(node, part);
    return;
  }
  // Same text as `docJsonParts` (snapshot-doc.ts).
  const fields: Record<string, unknown> = { _type: 'group', id: node.id, name: node.name, expanded: node.expanded };
  if (node.links !== undefined) fields.links = node.links;
  yield plainPart(`${JSON.stringify(fields).slice(0, -1)},"children":[`, part);
  for (let i = 0; i < node.children.length; i++) {
    if (i > 0) yield plainPart(',', part);
    yield* nodeParts(node.children[i]!, part);
  }
  yield plainPart(']}', part);
}

/** All parts of the `sceneNodes` array text (`[` … `]`), lazily (one reused part object). */
function* sceneParts(nodes: readonly DocNode[]): Generator<ScenePart> {
  const part: ScenePart = { text: '', key: '', cut: false };
  yield plainPart('[', part);
  for (let i = 0; i < nodes.length; i++) {
    if (i > 0) yield plainPart(',', part);
    const node = nodes[i]!;
    // Top-level fixtures without a nested generator (the common pixel case).
    if (node.kind !== 'group') yield fixturePart(node, part);
    else yield* nodeParts(node, part);
  }
  yield plainPart(']', part);
}

// ── Encode ───────────────────────────────────────────────────────────────────

/** Compressed segments of the last encode, by segment key (reused by the next one). */
let cache = new Map<string, string>();

/**
 * Compressed scene text (base64 segments) of `nodes`. Sliced: the walk
 * yields every `SLICE_MS`, and after every segment it had to compress.
 */
export async function encodeSceneSegments(nodes: readonly DocNode[]): Promise<string[]> {
  /** Segments of this encode by key (compressed or compressing). */
  const next = new Map<string, string | Promise<string>>();
  const out: (string | Promise<string>)[] = [];
  /** Compressions not settled yet, oldest first. */
  const inFlight: Promise<string>[] = [];
  // Inline compression (no worker): one segment per task, as before.
  const maxInFlight = deflatesInWorker() ? MAX_IN_FLIGHT : 1;
  let texts: string[] = [];
  let keys: string[] = [];
  let chars = 0;
  let sliceStart = performance.now();
  const close = async () => {
    const key = keys.join('|');
    let encoded = next.get(key) ?? cache.get(key);
    if (encoded === undefined) {
      const compressing = deflateSegment(texts.join(''));
      encoded = compressing;
      inFlight.push(compressing);
      // Bounded: wait for the oldest before queueing more texts.
      if (inFlight.length >= maxInFlight) await inFlight.shift();
      sliceStart = performance.now();
    }
    next.set(key, encoded);
    out.push(encoded);
    texts = [];
    keys = [];
    chars = 0;
  };
  let n = 0;
  for (const part of sceneParts(nodes)) {
    texts.push(part.text);
    keys.push(part.key);
    chars += part.text.length;
    if (chars >= MAX_SEGMENT_CHARS || (part.cut && chars >= MIN_SEGMENT_CHARS)) await close();
    // The walk itself (cached segments: no compression) in slices too.
    if ((++n & 63) === 0 && performance.now() - sliceStart > SLICE_MS) {
      await yieldTask();
      sliceStart = performance.now();
    }
  }
  if (texts.length > 0) await close();
  const segments = await Promise.all(out);
  // Keep only what this snapshot uses: the cache never outgrows one compact scene.
  const done = new Map<string, string>();
  for (const [key, value] of next) done.set(key, typeof value === 'string' ? value : await value);
  cache = done;
  return segments;
}

/** Drop the segment cache (tests, project switch). */
export function clearSceneSegmentCache(): void {
  cache = new Map();
}

// ── Decode ───────────────────────────────────────────────────────────────────

/** Calls `push` with the scene text of every segment, in order (yielding between segments). */
export async function decodeSceneSegments(segments: readonly unknown[], push: (text: string) => void): Promise<void> {
  const decoder = new TextDecoder();
  for (const segment of segments) {
    if (typeof segment !== 'string') throw new SyntaxError('compact snapshot: segment is not a string');
    push(decoder.decode(inflateSync(base64ToBytes(segment))));
    await yieldTask();
  }
}

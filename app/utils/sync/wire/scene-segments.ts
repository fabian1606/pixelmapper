import { deflateSync, inflateSync } from 'fflate';
import type { DocNode } from '~/utils/sync/snapshot-doc/snapshot-doc';
import { yieldTask } from '~/utils/sync/snapshot-doc/yield-task';
import { base64ToBytes, bytesToBase64 } from './base64';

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
 */

// ── Constants ────────────────────────────────────────────────────────────────

/** A segment closes at the next boundary fixture once it holds this many characters. */
const MIN_SEGMENT_CHARS = 128 * 1024;

/** A segment closes after the part that makes it this long, boundary or not. */
const MAX_SEGMENT_CHARS = 1024 * 1024;

/** Deflate level of segments (fflate default). */
const LEVEL = 6;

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

/** Parts of a doc node (groups as their JSON around the children); appended to `out`. */
function pushParts(node: DocNode, out: ScenePart[]): void {
  if (node.kind !== 'group') {
    out.push({ text: node.json, key: `F${node.hash}`, cut: isCut(node.hash) });
    return;
  }
  // Same text as `docJsonParts` (snapshot-doc.ts).
  const fields: Record<string, unknown> = { _type: 'group', id: node.id, name: node.name, expanded: node.expanded };
  if (node.links !== undefined) fields.links = node.links;
  const open = `${JSON.stringify(fields).slice(0, -1)},"children":[`;
  out.push({ text: open, key: open, cut: false });
  node.children.forEach((child, i) => {
    if (i > 0) out.push({ text: ',', key: ',', cut: false });
    pushParts(child, out);
  });
  out.push({ text: ']}', key: ']}', cut: false });
}

/** All parts of the `sceneNodes` array text (`[` … `]`). */
function sceneParts(nodes: readonly DocNode[]): ScenePart[] {
  const out: ScenePart[] = [{ text: '[', key: '[', cut: false }];
  nodes.forEach((node, i) => {
    if (i > 0) out.push({ text: ',', key: ',', cut: false });
    pushParts(node, out);
  });
  out.push({ text: ']', key: ']', cut: false });
  return out;
}

// ── Encode ───────────────────────────────────────────────────────────────────

/** Compressed segments of the last encode, by segment key (reused by the next one). */
let cache = new Map<string, string>();

/** Compressed scene text (base64 segments) of `nodes`. Sliced: yields between segments. */
export async function encodeSceneSegments(nodes: readonly DocNode[]): Promise<string[]> {
  const parts = sceneParts(nodes);
  const next = new Map<string, string>();
  const out: string[] = [];
  let texts: string[] = [];
  let keys: string[] = [];
  let chars = 0;
  let sliceStart = performance.now();
  const close = async () => {
    const key = keys.join('|');
    let encoded = next.get(key) ?? cache.get(key);
    if (encoded === undefined) {
      encoded = bytesToBase64(deflateSync(new TextEncoder().encode(texts.join('')), { level: LEVEL }));
      if (performance.now() - sliceStart > SLICE_MS) {
        await yieldTask();
        sliceStart = performance.now();
      }
    }
    next.set(key, encoded);
    out.push(encoded);
    texts = [];
    keys = [];
    chars = 0;
  };
  for (const part of parts) {
    texts.push(part.text);
    keys.push(part.key);
    chars += part.text.length;
    if (chars >= MAX_SEGMENT_CHARS || (part.cut && chars >= MIN_SEGMENT_CHARS)) await close();
  }
  if (texts.length > 0) await close();
  // Keep only what this snapshot uses: the cache never outgrows one compact scene.
  cache = next;
  return out;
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

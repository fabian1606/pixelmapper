import { docJsonParts, type SnapshotDoc } from './snapshot-doc';

/**
 * Request bodies that carry a project snapshot to the server
 * (`save-snapshot`, `create-project`) and the size the server path supports.
 *
 * The server stores a snapshot as one `jsonb` value in
 * `project_snapshots.snapshot` and receives it through an edge function that
 * parses the whole request (`req.json()`) and re-serializes it for the
 * insert. No size limit is configured in this repository (schema,
 * functions); the binding limits are the platform's:
 * - Supabase Edge Functions: 256 MB memory, 2 s CPU time per request
 *   (https://supabase.com/docs/guides/functions/limits). The request text,
 *   its parsed object graph (~1.3× the text for snapshot JSON) and the
 *   re-serialized insert body live at the same time: ≈ 4.3× the body plus
 *   the runtime, so bodies above ~50 MB exhaust the memory;
 * - Postgres `jsonb`: 255 MB per value (not reached first).
 * The client therefore does not send bodies above
 * `SERVER_SNAPSHOT_MAX_BYTES` (40 MiB, a margin below that estimate; not
 * measured against the deployed server). With ~370–450 bytes of JSON per
 * DMX channel that is ~90k–110k channels of individually programmed RGB
 * pixels as plain JSON; larger projects are sent compact
 * (`wire/snapshot-codec.ts`, ≈ 17–26 MB at 1M channels).
 */

// ── Limits ───────────────────────────────────────────────────────────────────

/** Largest snapshot JSON (UTF-8 bytes) the client sends to the server. */
export const SERVER_SNAPSHOT_MAX_BYTES = 40 * 1024 * 1024;

/** Largest keepalive request body browsers accept (unload snapshot). */
export const KEEPALIVE_MAX_BYTES = 64 * 1024;

// ── Bodies ───────────────────────────────────────────────────────────────────

/** Result of building a body: the JSON text, or null when it exceeds `maxBytes`. */
export interface SnapshotBody {
  json: string | null;
  /** UTF-8 size of the snapshot JSON (a lower bound when `json` is null). */
  bytes: number;
}

/** UTF-8 length of a string without encoding it. */
export function utf8Length(text: string): number {
  let bytes = text.length;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) continue;
    if (c < 0x800) bytes += 1;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      // Surrogate pair: 4 bytes for 2 code units.
      bytes += 2;
      i++;
    }
    else bytes += 2;
  }
  return bytes;
}

/**
 * Sum of the fixture fragments' JSON lengths of `nodes` (a lower bound of
 * the snapshot JSON's length), counted until it exceeds `limit`.
 */
function fragmentCharsUpTo(nodes: SnapshotDoc['nodes'], limit: number): number {
  let chars = 0;
  for (const node of nodes) {
    chars += node.kind === 'group' ? fragmentCharsUpTo(node.children, limit - chars) : node.json.length;
    if (chars > limit) return chars;
  }
  return chars;
}

/**
 * Request JSON `{ ...fields, snapshot: <doc as ProjectSnapshot JSON> }`, or
 * `json: null` when the snapshot exceeds `maxBytes`. The size is checked
 * from the parts' lengths before any large string is built.
 */
export function snapshotRequestJson(fields: Record<string, unknown>, doc: SnapshotDoc, maxBytes = SERVER_SNAPSHOT_MAX_BYTES): SnapshotBody {
  // Fixture texts alone over the limit: no parts list of the whole scene.
  const fragmentChars = fragmentCharsUpTo(doc.nodes, maxBytes);
  if (fragmentChars > maxBytes) return { json: null, bytes: fragmentChars };
  const parts = docJsonParts(doc);
  let chars = 0;
  for (const p of parts) chars += p.length;
  // UTF-8 bytes ≥ UTF-16 code units: over the limit already.
  if (chars > maxBytes) return { json: null, bytes: chars };
  const snapshotJson = parts.join('');
  const bytes = utf8Length(snapshotJson);
  if (bytes > maxBytes) return { json: null, bytes };
  const head = JSON.stringify(fields);
  const json = head === '{}' ? `{"snapshot":${snapshotJson}}` : `${head.slice(0, -1)},"snapshot":${snapshotJson}}`;
  return { json, bytes };
}
